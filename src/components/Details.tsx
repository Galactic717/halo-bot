import { useEffect, useRef, useState } from 'react';
import type { Agent, Routine, RoutineTrigger, Todo } from '../../host/types';
import { checkEndpoint } from '../../host/endpoint';
import { PERSONAS } from '../../host/personas';
import { readSite } from '../../host/sites';
import { MIN_INTERVAL_MINUTES } from '../../host/triggers';
import { Avatar, AVATAR_COLORS } from './Avatar';
import { FilesPane } from './Files';
import {
  ChevronLeftIcon,
  ChevronsRightIcon,
  ClockIcon,
  FolderIcon,
  MonitorIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SparkIcon,
  StopIcon,
  TrashIcon,
} from './Icons';
import { NumberSetting, when } from './ui';
import { Plan } from './Work';

const TABS = { overview: 'Overview', files: 'Files', settings: 'Settings' };
export type DetailsTab = keyof typeof TABS;

interface DetailsProps {
  agent: Agent;
  tab: DetailsTab;
  todos: Todo[];
  routines: Routine[];
  onTab: (tab: DetailsTab) => void;
  onClose: () => void;
  onUpdateAgent: (patch: Partial<Agent>) => Promise<void>;
  onDeleteAgent: () => Promise<void>;
  onOpenComputer: () => void;
  onOpenFile: (path: string) => void;
}

export function describeTrigger(trigger: RoutineTrigger): string {
  const hh = 'hour' in trigger ? String(trigger.hour).padStart(2, '0') : '';
  const mm = 'minute' in trigger ? String(trigger.minute).padStart(2, '0') : '';
  switch (trigger.kind) {
    case 'interval':
      return `every ${trigger.everyMinutes} min`;
    case 'daily':
      return `every day at ${hh}:${mm}`;
    case 'weekdays':
      return `weekdays at ${hh}:${mm}`;
    case 'webhook':
      return 'when its webhook is called';
    default:
      return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][trigger.weekday]} at ${hh}:${mm}`;
  }
}

export function Details({ agent, tab, todos, routines, onTab, onClose, onUpdateAgent, onDeleteAgent, onOpenComputer, onOpenFile }: DetailsProps) {
  const [openRoutineId, setOpenRoutineId] = useState<string | null>(null);
  const openRoutine = routines.find((r) => r.id === openRoutineId) ?? null;

  return (
    <aside className="details" aria-label={`About ${agent.name}`}>
      <div className="details__header">
        {openRoutine ? (
          <>
            <button className="icon-button" onClick={() => setOpenRoutineId(null)} aria-label="Back">
              <ChevronLeftIcon />
            </button>
            <span className="details__title">Routine</span>
          </>
        ) : (
          <div className="tabs" role="tablist" aria-label={`About ${agent.name}`}>
            {(Object.keys(TABS) as DetailsTab[]).map((id) => (
              <button key={id} role="tab" aria-selected={tab === id} data-active={tab === id} onClick={() => onTab(id)}>
                {TABS[id]}
              </button>
            ))}
          </div>
        )}
        <button className="icon-button" onClick={onClose} aria-label="Close details">
          <ChevronsRightIcon />
        </button>
      </div>

      <div className="details__body">
        {openRoutine ? (
          <RoutineEditor key={openRoutine.id} routine={openRoutine} onDone={() => setOpenRoutineId(null)} />
        ) : tab === 'files' ? (
          <FilesPane agent={agent} onOpen={onOpenFile} />
        ) : tab === 'settings' ? (
          <AgentSettings agent={agent} onUpdateAgent={onUpdateAgent} onDeleteAgent={onDeleteAgent} />
        ) : (
          <>
            <ScreenPreview agent={agent} onOpen={onOpenComputer} />
            <Plan todos={todos} />
            <TasksSection agent={agent} />
            <RoutinesSection agent={agent} routines={routines} onOpen={setOpenRoutineId} />
            <SkillsSection agent={agent} />
          </>
        )}
      </div>
    </aside>
  );
}

/** Standing work people ask for most. Made paused, so nothing starts before it has been read. */
const READY_MADE: { name: string; prompt: string; daily_at?: string; weekdays_at?: string; every_minutes?: number; continuity?: boolean }[] = [
  {
    name: 'Morning brief',
    weekdays_at: '08:30',
    prompt: 'Prepare a short brief for today. Look at what is open from our last conversations, at your notes and at anything I asked you to watch. Send one message: what needs me today, what changed since yesterday, and what you will do next. Leave out anything that has not changed.',
  },
  {
    name: 'Check-in',
    daily_at: '18:00',
    prompt: 'Look through what I asked you for that is not finished. If something is stuck, say what it needs from me in one line each. If nothing is stuck, answer with exactly: nothing new',
  },
  {
    name: 'Watch a page',
    every_minutes: 60,
    continuity: true,
    prompt: 'Open ADDRESS and compare it with what you saw last time. Tell me only what changed, with the old and the new value.',
  },
];

function RoutinesSection({
  agent,
  routines,
  onOpen,
}: {
  agent: Agent;
  routines: Routine[];
  onOpen: (id: string) => void;
}) {
  const create = async (from: Record<string, unknown> = { name: 'New routine', prompt: '', daily_at: '09:00' }) => {
    const routine = await window.halo.saveRoutine({ ...from, agentId: agent.id, enabled: false });
    if (routine) onOpen(routine.id);
  };

  return (
    <div>
      <div className="section-header">
        <span className="section-label">Routines</span>
        <button className="icon-button" onClick={() => void create()} aria-label="New routine">
          <PlusIcon size={14} />
        </button>
      </div>

      {routines.length === 0 && (
        <>
          <p className="empty-note">Work {agent.name} does by itself, on a schedule.</p>
          <div className="ready-made">
            {READY_MADE.map((routine) => (
              <button className="btn" key={routine.name} onClick={() => void create(routine)}>
                {routine.name}
              </button>
            ))}
          </div>
        </>
      )}

      {routines.map((routine) => (
        <button className="routine" key={routine.id} onClick={() => onOpen(routine.id)} aria-label={`Open routine ${routine.name}`}>
          <ClockIcon />
          <span style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
            <span className="routine__name">{routine.name}</span>
            <br />
            <span className="routine__when">
              {routine.triggers.map(describeTrigger).join(', ')}
              {routine.enabled ? (routine.nextRunAt && routine.nextRunAt < Date.now() + 366 * 86_400_000 ? ` · next ${when(routine.nextRunAt)}` : '') : ' · paused'}
            </span>
          </span>
        </button>
      ))}
    </div>
  );
}

/** What this bot has learned: skills it wrote itself or picked up from a demonstration, and the ones every bot comes with. */
function SkillsSection({ agent }: { agent: Agent }) {
  const [skills, setSkills] = useState<{ id: string; name: string; description: string; body: string; builtIn?: boolean }[]>([]);
  const [open, setOpen] = useState<string | null>(null);

  const load = () => {
    void window.halo.skills(agent.id).then(setSkills);
  };

  useEffect(load, [agent.id]);

  return (
    <div>
      <div className="section-header">
        <span className="section-label">Skills</span>
        <button className="icon-button" onClick={load} aria-label="Refresh skills">
          <RefreshIcon />
        </button>
      </div>

      {skills.every((skill) => skill.builtIn) && (
        <p className="empty-note">
          Nothing learned yet. Open the computer, press Teach a task, and do it once — the bot writes the skill itself.
        </p>
      )}

      {skills.map((skill) => (
        <div key={skill.id}>
          <div className="routine">
            <button className="routine__open" aria-expanded={open === skill.id} onClick={() => setOpen(open === skill.id ? null : skill.id)}>
              <SparkIcon />
              <span style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
                <span className="routine__name">{skill.name}</span>
                <br />
                <span className="routine__when">{`${skill.builtIn ? 'Comes with Halo. ' : ''}${skill.description || 'no description'}`}</span>
              </span>
            </button>
            {!skill.builtIn && (
              <button
                className="icon-button"
                aria-label={`Delete ${skill.name}`}
                onClick={() => confirm(`Delete the skill "${skill.name}"?`) && void window.halo.deleteSkill(agent.id, skill.name).then(load)}
              >
                <TrashIcon />
              </button>
            )}
          </div>
          {open === skill.id && <div className="skill-body">{skill.body}</div>}
        </div>
      ))}
    </div>
  );
}

/** Background workers and long shells, with a way to stop one that is stuck. */
function TasksSection({ agent }: { agent: Agent }) {
  const [tasks, setTasks] = useState<{ id: string; kind: string; description: string; status: string; seconds: number; steps: number }[]>(
    [],
  );

  useEffect(() => {
    let alive = true;
    const load = () => {
      void window.halo.tasks(agent.id).then((rows) => {
        if (alive) setTasks(rows);
      });
    };
    load();
    const timer = setInterval(load, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [agent.id]);

  if (tasks.length === 0) return null;

  return (
    <div>
      <div className="section-label">Running now</div>
      {tasks.map((task) => (
        <div className="routine" key={task.id}>
          <span className="spinner" />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span className="routine__name">{task.description || task.kind}</span>
            <br />
            <span className="routine__when">
              {task.kind} · {task.seconds}s{task.steps > 0 ? ` · ${task.steps} steps` : ''}
            </span>
          </span>
          <button className="icon-button" aria-label={`Stop ${task.description || task.kind}`} title="Stop" onClick={() => void window.halo.stopTask(task.id)}>
            <StopIcon />
          </button>
        </div>
      ))}
    </div>
  );
}

/** The preview is the bot's real screen, laid over this slot at a quarter scale. */
function ScreenPreview({ agent, onOpen }: { agent: Agent; onOpen: () => void }) {
  const slot = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = slot.current;
    if (!el) return;
    const report = () => {
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) return;
      void window.halo.computerPreview(agent.id, {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    window.addEventListener('resize', report);
    const timer = setInterval(report, 1500);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', report);
      clearInterval(timer);
      void window.halo.computerPreviewClear();
    };
  }, [agent.id]);

  return (
    <div>
      <button className="screen-preview" onClick={onOpen} aria-label={`${agent.name}'s screen`}>
        <div className="screen-preview__slot" ref={slot}>
          <MonitorIcon size={22} />
        </div>
      </button>
      <div className="screen-caption">{agent.name}&apos;s screen — click to take over</div>
    </div>
  );
}

const EMPTY_TRIGGER: RoutineTrigger = { kind: 'daily', hour: 9, minute: 0 };

function RoutineEditor({ routine, onDone }: { routine: Routine; onDone: () => void }) {
  const [name, setName] = useState(routine.name);
  const [prompt, setPrompt] = useState(routine.prompt);
  const [triggers, setTriggers] = useState<RoutineTrigger[]>(routine.triggers.length ? routine.triggers : [EMPTY_TRIGGER]);
  const [refused, setRefused] = useState('');
  const [tried, setTried] = useState(false);

  const save = async (patch: Partial<Routine> = {}) => {
    const saved = await window.halo.saveRoutine({
      id: routine.id,
      agentId: routine.agentId,
      createdAt: routine.createdAt,
      runs: routine.runs,
      lastRunAt: routine.lastRunAt,
      lastOutput: routine.lastOutput,
      maxRunsPerDay: routine.maxRunsPerDay,
      continuity: routine.continuity,
      enabled: routine.enabled,
      name,
      prompt,
      triggers,
      ...patch,
    });
    // It used to answer with nothing at all, and the switch just did not move.
    setRefused(saved ? '' : 'Twenty routines are already switched on, which is the limit. Pause one first.');
  };

  const setTrigger = (index: number, next: RoutineTrigger) => {
    const list = triggers.map((t, i) => (i === index ? next : t));
    setTriggers(list);
    void save({ triggers: list });
  };

  return (
    <>
      <div className="routine-editor__top">
        <button
          className="switch"
          role="switch"
          aria-checked={routine.enabled}
          data-on={routine.enabled}
          aria-label="Active"
          onClick={() => void save({ enabled: !routine.enabled })}
        />
        <span style={{ flex: 1 }}>{routine.enabled ? 'Active' : 'Paused'}</span>
        <button
          className="btn"
          onClick={() => {
            if (!confirm(`Delete the routine "${routine.name}"?`)) return;
            void window.halo.deleteRoutine(routine.id);
            onDone();
          }}
        >
          Delete
        </button>
        <button
          className="btn"
          data-variant="primary"
          disabled={!prompt.trim()}
          onClick={() => {
            setTried(true);
            void window.halo.runRoutine(routine.id);
          }}
        >
          <PlayIcon size={12} /> Run now
        </button>
      </div>
      {refused && <p className="setup__error" role="alert">{refused}</p>}
      {tried && <p className="setting-row__desc" role="status">Started. What it does shows in the chat.</p>}

      <div className="field">
        <label>Name</label>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => void save()} />
      </div>

      <div className="field">
        <label>Instruction</label>
        <textarea
          className="textarea"
          style={{ minHeight: 120 }}
          value={prompt}
          placeholder="What should happen each time this fires?"
          onChange={(e) => setPrompt(e.target.value)}
          onBlur={() => void save()}
        />
      </div>

      <div>
        <div className="section-label">When to run</div>
        <div className="card">
          {triggers.map((trigger, i) => (
            <TriggerRow
              key={i}
              trigger={trigger}
              onChange={(next) => setTrigger(i, next)}
              onRemove={
                triggers.length > 1
                  ? () => {
                      const list = triggers.filter((_, index) => index !== i);
                      setTriggers(list);
                      void save({ triggers: list });
                    }
                  : undefined
              }
            />
          ))}
          <button
            className="btn"
            style={{ width: '100%', marginTop: 8 }}
            onClick={() => {
              const list = [...triggers, EMPTY_TRIGGER];
              setTriggers(list);
              void save({ triggers: list });
            }}
          >
            <PlusIcon size={13} /> Add another
          </button>
        </div>
      </div>

      <div className="field">
        <label>Most runs per day</label>
        <NumberSetting value={routine.maxRunsPerDay ?? 24} min={1} max={500} aria-label="Most runs per day" onSave={(maxRunsPerDay) => void save({ maxRunsPerDay })} />
        <div className="setting-row__desc">If it hits this, Halo pauses the routine instead of running it again.</div>
      </div>

      {/*
        A watcher that cannot see what it said last time says the same thing every hour, and a
        routine that reports "still fine" hourly is one the user mutes. With this it is fed its own
        last report and told to stay quiet when nothing has moved.
      */}
      <div className="setting-row">
        <div className="setting-row__text">
          <div>Remember its last report</div>
          <div className="setting-row__desc">Feeds the bot what it told you last time so it can stay quiet when nothing changed.</div>
        </div>
        <button
          className="switch"
          role="switch"
          aria-checked={routine.continuity === true}
          data-on={routine.continuity === true}
          aria-label="Remember its last report"
          onClick={() => void save({ continuity: !routine.continuity })}
        />
      </div>

      <div>
        <div className="section-label">Run history</div>
        {(routine.failureStreak ?? 0) > 0 && (
          <p className="empty-note">Failed {routine.failureStreak} time(s) in a row. Halo pauses a routine after three.</p>
        )}
        {(routine.runs ?? []).length === 0 ? (
          <p className="empty-note">No runs yet</p>
        ) : (
          [...(routine.runs ?? [])].reverse().map((run, i) => (
            <div className="routine__when" key={i} style={{ padding: '4px 0' }}>
              {new Date(run.at).toLocaleString()} · {run.status}
              {run.note ? ` · ${run.note}` : ''}
            </div>
          ))
        )}
      </div>
    </>
  );
}

function TriggerRow({
  trigger,
  onChange,
  onRemove,
}: {
  trigger: RoutineTrigger;
  onChange: (next: RoutineTrigger) => void;
  onRemove?: () => void;
}) {
  const time = 'hour' in trigger ? `${String(trigger.hour).padStart(2, '0')}:${String(trigger.minute).padStart(2, '0')}` : '09:00';

  const changeKind = (kind: RoutineTrigger['kind']) => {
    const [h, m] = time.split(':').map(Number);
    if (kind === 'interval') onChange({ kind: 'interval', everyMinutes: 60 });
    else if (kind === 'weekly') onChange({ kind: 'weekly', weekday: 1, hour: h ?? 9, minute: m ?? 0 });
    // The token is the hook's whole address, so it is minted once here and never edited afterwards.
    else if (kind === 'webhook') onChange({ kind: 'webhook', token: crypto.randomUUID().replace(/-/g, '') });
    else onChange({ kind, hour: h ?? 9, minute: m ?? 0 } as RoutineTrigger);
  };

  const changeTime = (value: string) => {
    const [h, m] = value.split(':').map(Number);
    if (trigger.kind === 'interval' || trigger.kind === 'webhook') return;
    onChange({ ...trigger, hour: h ?? 9, minute: m ?? 0 });
  };

  return (
    <div className="trigger-row">
      <ClockIcon />
      <select className="input" value={trigger.kind} onChange={(e) => changeKind(e.target.value as RoutineTrigger['kind'])}>
        <option value="daily">Every day</option>
        <option value="weekdays">Weekdays</option>
        <option value="weekly">Weekly</option>
        <option value="interval">Every N minutes</option>
        <option value="webhook">Webhook</option>
      </select>

      {trigger.kind === 'weekly' && (
        <select
          className="input"
          value={trigger.weekday}
          onChange={(e) => onChange({ ...trigger, weekday: Number(e.target.value) })}
        >
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => (
            <option key={d} value={i}>
              {d}
            </option>
          ))}
        </select>
      )}

      {trigger.kind === 'webhook' ? (
        <WebhookUrl token={trigger.token} />
      ) : trigger.kind === 'interval' ? (
        <NumberSetting value={trigger.everyMinutes} min={MIN_INTERVAL_MINUTES} max={7 * 24 * 60} aria-label="Minutes between runs" onSave={(everyMinutes) => onChange({ kind: 'interval', everyMinutes })} />
      ) : (
        <input className="input" type="time" value={time} onChange={(e) => changeTime(e.target.value)} />
      )}

      {onRemove && (
        <button className="icon-button" onClick={onRemove} aria-label="Remove trigger">
          <TrashIcon />
        </button>
      )}
    </div>
  );
}

/**
 * The loopback URL that fires this routine. Read-only and click-to-copy: it is an address to paste into
 * Task Scheduler or a script, never something to type by hand.
 */
function WebhookUrl({ token }: { token: string }) {
  const [url, setUrl] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void window.halo.webhookUrl(token).then(setUrl);
  }, [token]);

  return (
    <input
      className="input"
      readOnly
      value={copied ? 'Copied' : url || 'listener not running'}
      title={url ? `POST to ${url} to run this routine. Whatever is sent along is handed to the bot.` : 'The webhook listener could not start'}
      onFocus={(e) => e.currentTarget.select()}
      onClick={() => {
        if (!url) return;
        void navigator.clipboard.writeText(url);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    />
  );
}

/** Whether a bot asks before a site that is new to it, and the sites it opens without asking. "Always" on a card adds one. */
function Sites({ asks, listed, onChange }: { asks: boolean; listed: string[]; onChange: (patch: Pick<Agent, 'asksBeforeNewSites' | 'allowedDomains'>) => void }) {
  const [draft, setDraft] = useState('');
  const site = readSite(draft);
  const add = () => {
    if (!site) return;
    onChange({ allowedDomains: [...new Set([...listed, site])] });
    setDraft('');
  };
  return (
    <>
      <div className="setting-row">
        <div className="setting-row__text">
          <div>Ask before new sites</div>
          <div className="setting-row__desc">
            On, it asks before opening a site you have not named in the chat and not listed here, and a page cannot lead it
            to one. Off, it goes where a page sends it; what it knows can then go with it in ways Halo does not catch.
          </div>
        </div>
        <button
          className="switch"
          role="switch"
          aria-checked={asks}
          data-on={asks}
          aria-label="Ask before new sites"
          onClick={() => onChange({ asksBeforeNewSites: !asks })}
        />
      </div>
      {asks && (
        <div className="setting-row" style={{ display: 'block' }}>
          <div className="setting-row__text">
            <div>Sites it may open</div>
            <div className="setting-row__desc">
              For its browser and for fetching pages. example.com is that site alone, *.example.com is everything under it too.
            </div>
          </div>
          {listed.map((entry) => (
            <div className="member-row" key={entry}>
              <MonitorIcon size={14} />
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{entry}</span>
              <button className="icon-button" aria-label={`Remove ${entry}`} onClick={() => onChange({ allowedDomains: listed.filter((s) => s !== entry) })}>
                <TrashIcon />
              </button>
            </div>
          ))}
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input
              className="input"
              style={{ flex: 1, minWidth: 0 }}
              value={draft}
              placeholder="example.com"
              aria-label="Site to add"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && add()}
            />
            <button className="btn" disabled={!site} onClick={add}>
              <PlusIcon size={13} /> Add
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function AgentSettings({
  agent,
  onUpdateAgent,
  onDeleteAgent,
}: {
  agent: Agent;
  onUpdateAgent: (patch: Partial<Agent>) => Promise<void>;
  onDeleteAgent: () => Promise<void>;
}) {
  const [name, setName] = useState(agent.name);
  const [title, setTitle] = useState(agent.title);
  const [description, setDescription] = useState(agent.description);
  const [memory, setMemory] = useState('');
  const [boxDir, setBoxDir] = useState('');
  const [model, setModel] = useState(agent.model ?? '');
  const [persona, setPersona] = useState(agent.persona ?? '');
  const [models, setModels] = useState<string[]>([]);
  const [endpoint, setEndpoint] = useState(agent.endpoint ?? '');
  const [endpointAuth, setEndpointAuth] = useState('');
  const [endpointError, setEndpointError] = useState('');

  useEffect(() => {
    setName(agent.name);
    setTitle(agent.title);
    setPersona(agent.persona ?? '');
    setDescription(agent.description);
    setModel(agent.model ?? '');
    setEndpoint(agent.endpoint ?? '');
    void window.halo.memory(agent.id).then(setMemory);
    void window.halo.boxDir(agent.id).then(setBoxDir);
    void window.halo.models().then((result) => {
      if (Array.isArray(result)) setModels(result);
    });
  }, [agent.id, agent.name, agent.title, agent.description]);

  return (
    <>
      <div style={{ display: 'grid', placeItems: 'center', gap: 12 }}>
        <Avatar agent={agent} size={56} />
        <div className="approval__actions">
          <button
            className="btn"
            onClick={async () => {
              const next = await window.halo.pickAvatar(agent.id);
              if (next) void onUpdateAgent({ avatar: next.avatar });
            }}
          >
            Upload picture
          </button>
          {agent.avatar.image && (
            <button className="btn" onClick={() => void onUpdateAgent({ avatar: { color: agent.avatar.color, face: agent.avatar.face } })}>
              Use the drawn face
            </button>
          )}
        </div>

        <div className="swatches">
          {AVATAR_COLORS.map((color) => (
            <button
              key={color}
              className="swatch"
              data-selected={agent.avatar.color === color}
              style={{ background: `var(--avatar-${color})` }}
              aria-label={color}
              onClick={() => void onUpdateAgent({ avatar: { ...agent.avatar, color } })}
            />
          ))}
        </div>
      </div>

      <div>
        <div className="field">
          <label>Name</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => void onUpdateAgent({ name })} />
        </div>
        <div className="field">
          <label>Title</label>
          <input
            className="input"
            value={title}
            placeholder="Describe what this bot does"
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => void onUpdateAgent({ title })}
          />
        </div>
        <div className="field">
          <label>Description</label>
          <textarea
            className="textarea"
            value={description}
            placeholder="What this bot is for"
            onChange={(e) => setDescription(e.target.value)}
            onBlur={() => void onUpdateAgent({ description })}
          />
        </div>
      </div>

      <div className="field">
        <label>How it talks</label>
        <div className="persona-grid">
          {PERSONAS.map((p) => (
            <button
              key={p.id}
              className="persona-chip"
              data-selected={!agent.persona && (agent.personaId ?? 'colleague') === p.id}
              title={p.blurb}
              onClick={() => void onUpdateAgent({ personaId: p.id, persona: '' })}
            >
              <span className="persona-chip__glyph">{p.glyph}</span>
              <span className="persona-chip__label">{p.label}</span>
            </button>
          ))}
          <button
            className="persona-chip"
            data-selected={Boolean(agent.persona)}
            title="Write your own"
            onClick={() => void onUpdateAgent({ persona: agent.persona || ' ' })}
          >
            <span className="persona-chip__glyph">✎</span>
            <span className="persona-chip__label">Custom</span>
          </button>
        </div>
        {agent.persona ? (
          <textarea
            className="textarea"
            value={persona}
            placeholder="Talk like a 1940s newsreel announcer. Keep every fact, path and number exact."
            onChange={(e) => setPersona(e.target.value)}
            onBlur={() => void onUpdateAgent({ persona: persona.trim() })}
          />
        ) : (
          <div className="setting-row__desc">
            {PERSONAS.find((p) => p.id === (agent.personaId ?? 'colleague'))?.blurb}
          </div>
        )}
        <div className="setting-row__desc">
          A voice changes how it sounds, never what it is allowed to do. The approval gate and Halo's floor are
          the same whichever one you pick.
        </div>
      </div>

      <div className="field">
        <label>Model</label>
        <input
          className="input"
          value={model}
          placeholder="use the default"
          list="halo-agent-models"
          onChange={(e) => setModel(e.target.value)}
          onBlur={() => void onUpdateAgent({ model: model.trim() })}
        />
        <datalist id="halo-agent-models">
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <div className="setting-row__desc">Give a heavy bot a bigger model and a watcher a small one.</div>
      </div>

      {/*
        An agent somebody else wrote, on any framework, over AG-UI. It is offered Halo's tools and
        every call it makes still goes through the approval gate and onto the trail — which is why
        this can be a text box rather than a decision about trust. Only a person sets it; no tool can.
      */}
      <div className="field">
        <label>Agent endpoint</label>
        <input
          className="input"
          value={endpoint}
          placeholder="http://localhost:8000/ (AG-UI, optional)"
          onChange={(e) => setEndpoint(e.target.value)}
          onBlur={() => {
            const value = endpoint.trim();
            const verdict = value ? checkEndpoint(value) : ({ ok: true, url: '' } as const);
            if (!verdict.ok) {
              setEndpointError(verdict.reason);
              return;
            }
            setEndpointError('');
            void onUpdateAgent({ endpoint: value });
          }}
        />
        <div className="setting-row__desc" data-tone={endpointError ? 'danger' : undefined}>
          {endpointError || 'Runs this bot on an AG-UI agent instead of the local loop. Leave empty for the normal bot.'}
        </div>
      </div>

      {endpoint.trim() !== '' && (
        <div className="field">
          <label>Authorization header</label>
          <input
            className="input"
            type="password"
            value={endpointAuth}
            placeholder={agent.endpointAuth ? '••••••••' : 'Bearer …'}
            onChange={(e) => setEndpointAuth(e.target.value)}
            onBlur={() => endpointAuth && void onUpdateAgent({ endpointAuth })}
          />
          <div className="setting-row__desc">Encrypted with the OS keychain before it is written, like the API key.</div>
        </div>
      )}

      <div className="card">
        <div className="setting-row">
          <div className="setting-row__text">
            <div>Notifications</div>
            <div className="setting-row__desc">Get notified when this bot finishes or needs input</div>
          </div>
          <button
            className="switch"
            role="switch"
            aria-checked={agent.notifications}
            data-on={agent.notifications}
            aria-label="Notifications"
            onClick={() => void onUpdateAgent({ notifications: !agent.notifications })}
          />
        </div>
      </div>

      <div>
        <div className="section-label">Permissions</div>
        <div className="card">
          <div className="setting-row">
            <div className="setting-row__text">
              <div>On your computer</div>
              <div className="setting-row__desc">Overrides the global setting for this bot alone.</div>
            </div>
            <select
              className="input"
              style={{ width: 150 }}
              value={agent.localExecution ?? 'inherit'}
              onChange={(e) => void onUpdateAgent({ localExecution: e.target.value as NonNullable<Agent['localExecution']> })}
            >
              <option value="inherit">Use global</option>
              <option value="ask">Ask every time</option>
              <option value="allow">Allow</option>
              <option value="never">Never</option>
            </select>
          </div>

          <div className="setting-row">
            <div className="setting-row__text">
              <div>Network in its box</div>
              <div className="setting-row__desc">
                Off keeps anything it reads from being sent out by its shell. Turn on for installs and downloads.
              </div>
            </div>
            <button
              className="switch"
              role="switch"
              aria-checked={agent.boxNetwork === true}
              data-on={agent.boxNetwork === true}
              aria-label="Network in its box"
              onClick={() => void onUpdateAgent({ boxNetwork: !agent.boxNetwork })}
            />
          </div>

          <div className="setting-row" style={{ display: 'block' }}>
            <div className="setting-row__text">
              <div>Folders it may use freely</div>
              <div className="setting-row__desc">Anything inside these runs without an approval prompt.</div>
            </div>
            {(agent.allowedPaths ?? []).map((path) => (
              <div className="member-row" key={path}>
                <FolderIcon size={14} />
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' }}>{path}</span>
                <button
                  className="icon-button"
                  aria-label={`Remove ${path}`}
                  onClick={() => void onUpdateAgent({ allowedPaths: (agent.allowedPaths ?? []).filter((p) => p !== path) })}
                >
                  <TrashIcon />
                </button>
              </div>
            ))}
            <button
              className="btn"
              style={{ width: '100%', marginTop: 8 }}
              onClick={async () => {
                const picked = await window.halo.pickFolder();
                if (picked) void onUpdateAgent({ allowedPaths: [...new Set([...(agent.allowedPaths ?? []), picked])] });
              }}
            >
              <PlusIcon size={13} /> Add a folder
            </button>
          </div>

          <Sites asks={agent.asksBeforeNewSites === true} listed={agent.allowedDomains ?? []} onChange={(patch) => void onUpdateAgent(patch)} />
        </div>
      </div>

      <div>
        <div className="section-label">Memory</div>
        <textarea
          className="textarea"
          style={{ minHeight: 160, fontFamily: 'var(--font-mono)', fontSize: 12 }}
          value={memory}
          placeholder={'profile: who the user is\nlog: what is going on\nnote: minor detail'}
          onChange={(e) => setMemory(e.target.value)}
          onBlur={() => void window.halo.saveMemory(agent.id, memory).then(() => window.halo.memory(agent.id).then(setMemory))}
        />
        <div className="setting-row__desc">
          One fact per line, tagged <code>profile</code>, <code>log</code> or <code>note</code>. This is what the bot
          actually reads at the start of every turn.
        </div>
      </div>

      <div>
        <div className="section-label">Box</div>
        <button className="btn" style={{ width: '100%' }} onClick={() => void window.halo.openPath(boxDir)}>
          Open {boxDir.split(/[\\/]/).slice(-2).join('/')}
        </button>
      </div>

      <button
        className="btn"
        data-variant="danger"
        onClick={() => {
          if (confirm(`Delete ${agent.name} and all of its history?`)) void onDeleteAgent();
        }}
      >
        <TrashIcon /> Delete bot
      </button>
    </>
  );
}
