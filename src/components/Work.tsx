import { useEffect, useState, type ReactNode } from 'react';
import type { Agent, ApprovalRequest, Todo, WorkView } from '../../host/types';
import { ApprovalDock } from './ApprovalDock';
import { Avatar } from './Avatar';
import { ClockIcon, StopIcon } from './Icons';
import { plain } from './Markdown';
import { duration, when } from './ui';

/** Everything the bots are doing, waiting for and about to do, in one place. */
export function Work({ agents, approvals, onOpen }: { agents: Agent[]; approvals: ApprovalRequest[]; onOpen: (id: string) => void }) {
  const [view, setView] = useState<WorkView | null>(null);

  useEffect(() => {
    const load = () => void window.halo.work().then(setView);
    load();
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, []);

  const byId = new Map(agents.map((a) => [a.id, a]));
  const row = (agentId: string, key: string, body: ReactNode, end?: ReactNode) => {
    const agent = byId.get(agentId);
    if (!agent) return null;
    return (
      <div className="work-row" key={key}>
        <button className="work-row__main" onClick={() => onOpen(agentId)} aria-label={`Open ${agent.name}`}>
          <Avatar agent={agent} size={26} />
          <span className="work-row__body">
            <span className="work-row__name">{agent.name}</span>
            {body}
          </span>
        </button>
        {end}
      </div>
    );
  };

  return (
    <main className="chat work">
      <header className="chat__header">
        <span className="work__title">Work</span>
      </header>
      <div className="transcript" tabIndex={0}>
        <div className="transcript__inner work__inner">
          {approvals.length > 0 && (
            <section>
              <h2 className="section-label">Waiting for you</h2>
              {approvals.map((approval) => (
                <ApprovalDock key={approval.id} approval={approval} />
              ))}
            </section>
          )}

          <section>
            <h2 className="section-label">Now</h2>
            {view?.running.length === 0 && <p className="empty-note">Nothing is running.</p>}
            {view?.running.map((run) =>
              row(
                run.agentId,
                run.agentId,
                <>
                  <span className="work-row__about">
                    {approvals.some((a) => a.agentId === run.agentId) ? 'Waiting for your answer' : (run.plan.find((t) => t.status === 'in_progress')?.content ?? 'Working')} · {duration((Date.now() - run.since) / 1000)}
                    {run.plan.length > 0 && ` · ${run.plan.filter((t) => t.status === 'completed').length} of ${run.plan.length}`}
                  </span>
                  {run.tasks.map((task) => (
                    <span className="work-row__about" key={task.id}>
                      ↳ {task.description || task.kind} · {duration(task.seconds)}
                    </span>
                  ))}
                </>,
                <button className="icon-button" onClick={() => void window.halo.stop(run.agentId)} aria-label={`Stop ${byId.get(run.agentId)?.name}`} title="Stop">
                  <StopIcon />
                </button>,
              ),
            )}
          </section>

          {view && view.next.length > 0 && (
            <section>
              <h2 className="section-label">Next</h2>
              {view.next.slice(0, 12).map((next) => row(next.agentId, next.routineId, <span className="work-row__about">{next.name}</span>, <span className="work-row__when"><ClockIcon size={12} /> {when(next.at)}</span>))}
            </section>
          )}

          {view && view.recent.length > 0 && (
            <section>
              <h2 className="section-label">Finished since Halo was opened</h2>
              {view.recent.slice(0, 20).map((done) =>
                row(
                  done.agentId,
                  `${done.agentId}-${done.at}`,
                  <span className="work-row__about" data-ok={done.ok}>
                    {done.ok ? '' : 'Did not finish: '}
                    {plain(done.text)}
                  </span>,
                  <span className="work-row__when">{when(done.at)}</span>,
                ),
              )}
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

/** The bot's own list of what it is going to do, ticked off as it goes. */
export function Plan({ todos }: { todos: Todo[] }) {
  if (todos.length === 0) return null;
  const done = todos.filter((t) => t.status === 'completed').length;
  return (
    <section aria-label="Plan">
      <div className="section-header">
        <span className="section-label">Plan</span>
        <span className="section-label">
          {done} of {todos.length}
        </span>
      </div>
      <ol className="plan">
        {todos.map((todo, i) => (
          <li key={i} data-status={todo.status}>
            <span className="plan__mark" aria-label={todo.status.replace('_', ' ')}>
              {todo.status === 'completed' ? '✓' : todo.status === 'in_progress' ? <span className="spinner" /> : '○'}
            </span>
            <span>{todo.content}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
