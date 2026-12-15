import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Agent, ApprovalRequest, Channel, HaloEvent, Routine, Settings, Todo } from '../host/types';
import { AboutModal } from './components/AboutModal';
import { ChannelDetails } from './components/ChannelDetails';
import { Chat } from './components/Chat';
import { ComputerPane } from './components/ComputerPane';
import { Details, type DetailsTab } from './components/Details';
import { FileViewer } from './components/Files';
import { WarningIcon } from './components/Icons';
import { OpenFile } from './components/Markdown';
import { Onboarding, type NewBotInput } from './components/Onboarding';
import { PluginsModal } from './components/PluginsModal';
import { SearchModal } from './components/SearchModal';
import { SettingsModal } from './components/SettingsModal';
import { Setup } from './components/Setup';
import { Sidebar } from './components/Sidebar';
import { Work } from './components/Work';
import { forgetConversation, hear, loadPreviews } from './conversations';

export interface ComputerState {
  agentId: string | null;
  url: string;
  title: string;
  visible: boolean;
}

export interface ControlView {
  holder: 'bot' | 'human';
  requested: boolean;
  instruction?: string;
}

type Screen = 'chat' | 'work' | 'new';
type Overlay = 'settings' | 'model' | 'plugins' | 'about' | 'search' | null;

const HIS: ControlView = { holder: 'bot', requested: false };

export function App() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [notes, setNotes] = useState<Record<string, string | undefined>>({});
  const [todos, setTodos] = useState<Record<string, Todo[]>>({});
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [computer, setComputer] = useState<ComputerState>({ agentId: null, url: '', title: '', visible: false });
  const [teaching, setTeaching] = useState<{ agentId: string; seconds: number; steps: number } | null>(null);
  /** Who has the wheel on each bot's browser, and what it asked for when it handed over. */
  const [control, setControl] = useState<Record<string, ControlView>>({});
  const [providerError, setProviderError] = useState<string | null>(null);
  const [confinementError, setConfinementError] = useState<string | null>(null);

  const [activeId, setActiveId] = useState<string | null>(null);
  const [screen, setScreen] = useState<Screen>('chat');
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [detailsTab, setDetailsTab] = useState<DetailsTab | null>(() => (window.innerWidth <= 1060 ? null : 'overview'));
  const [file, setFile] = useState<{ agentId: string; path: string } | null>(null);
  const [goTo, setGoTo] = useState<string>();

  /** What is in front of the user, for events that arrive long after the handler was made. */
  const looking = useRef<string | null>(null);
  looking.current = screen === 'chat' ? activeId : null;

  const open = useCallback((id: string, messageId?: string) => {
    setActiveId(id);
    setScreen('chat');
    setGoTo(messageId);
    setUnread((cur) => (cur[id] ? { ...cur, [id]: 0 } : cur));
  }, []);

  useEffect(() => {
    const unsubscribe = window.halo.onEvent((event: HaloEvent) => {
      if (event.type === 'message' && event.message.role === 'agent' && event.message.text.trim()) {
        const id = event.message.agentId;
        if (id !== looking.current || document.hidden) setUnread((cur) => ({ ...cur, [id]: (cur[id] ?? 0) + 1 }));
      }
      if (hear(event)) return;
      switch (event.type) {
        case 'agents':
          setAgents(event.agents);
          break;
        case 'status':
          setNotes((cur) => ({ ...cur, [event.agentId]: event.note }));
          setAgents((cur) => cur.map((a) => (a.id === event.agentId && a.status !== event.status ? { ...a, status: event.status } : a)));
          break;
        case 'approval':
          setApprovals((cur) => (cur.some((a) => a.id === event.approval.id) ? cur : [...cur, event.approval]));
          break;
        case 'approval.resolved':
          setApprovals((cur) => cur.filter((a) => a.id !== event.id));
          break;
        case 'todos':
          setTodos((cur) => ({ ...cur, [event.agentId]: event.todos }));
          break;
        case 'routines':
          setRoutines(event.routines);
          break;
        case 'channels':
          setChannels(event.channels);
          break;
        case 'confinement':
          setConfinementError(event.confined ? null : event.detail);
          break;
        case 'provider':
          setProviderError(event.ok ? null : event.kind === 'model' ? (event.error ?? 'this model will not work') : `No answer from the model server at ${event.baseUrl}`);
          break;
        case 'settings':
          setSettings(event.settings);
          break;
        case 'computer':
          setComputer({ agentId: event.agentId, url: event.url, title: event.title, visible: event.visible });
          break;
        case 'control': {
          const { holder, requested, instruction } = event;
          setControl((cur) => ({ ...cur, [event.agentId]: { holder, requested, ...(instruction ? { instruction } : {}) } }));
          break;
        }
        case 'teaching':
          setTeaching(event.recording ? { agentId: event.agentId, seconds: event.seconds, steps: event.steps } : null);
          break;
        case 'focus':
          open(event.agentId);
          break;
        case 'error':
          console.error('[halo]', event.message);
          break;
        default:
          break;
      }
    });
    void (async () => {
      const snap = await window.halo.snapshot();
      setAgents(snap.agents);
      setChannels(snap.channels);
      setSettings(snap.settings);
      setRoutines(snap.routines);
      setApprovals(snap.approvals);
      setActiveId((cur) => cur ?? snap.activeAgentId);
      if (snap.confinement && !snap.confinement.confined) setConfinementError(snap.confinement.detail);
      setTeaching(await window.halo.teachStatus());
      await loadPreviews();
    })();
    return unsubscribe;
  }, [open]);

  // Made narrow, the window has no room for the details beside the chat, and they would cover it.
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 1060px)');
    const close = () => narrow.matches && setDetailsTab(null);
    narrow.addEventListener('change', close);
    return () => narrow.removeEventListener('change', close);
  }, []);

  const theme = settings?.theme;
  useEffect(() => {
    if (!theme) return undefined;
    const light = window.matchMedia('(prefers-color-scheme: light)');
    const apply = () => {
      const resolved = theme === 'system' ? (light.matches ? 'light' : 'dark') : theme;
      document.documentElement.dataset.theme = resolved;
      // The native title bar is painted by Windows, so it has to be told about the theme too.
      void window.halo.setTheme(resolved);
    };
    apply();
    light.addEventListener('change', apply);
    return () => light.removeEventListener('change', apply);
  }, [theme]);

  const agent = useMemo(() => agents.find((a) => a.id === activeId) ?? null, [agents, activeId]);
  const channel = useMemo(() => channels.find((c) => c.id === activeId) ?? null, [channels, activeId]);
  const members = useMemo(() => (channel ? channel.memberIds.flatMap((id) => agents.find((a) => a.id === id) ?? []) : []), [channel, agents]);

  // The bot on screen was deleted, here or anywhere else: show another one, not an empty page.
  useEffect(() => {
    if (!settings || !activeId || agent || channel) return;
    forgetConversation(activeId);
    setActiveId(agents.find((a) => !a.hidden)?.id ?? channels[0]?.id ?? null);
  }, [settings, activeId, agent, channel, agents, channels]);

  const agentId = agent?.id;
  useEffect(() => {
    if (agentId) void window.halo.todos(agentId).then((list) => setTodos((cur) => ({ ...cur, [agentId]: list })));
  }, [agentId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const go = { k: () => setOverlay('search'), n: () => setScreen('new'), ',': () => setOverlay('settings') }[e.key.toLowerCase()];
      if (!go) return;
      e.preventDefault();
      go();
    };
    const onVisible = () => {
      const id = looking.current;
      if (!document.hidden && id) setUnread((cur) => (cur[id] ? { ...cur, [id]: 0 } : cur));
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  useEffect(() => void window.halo.reportUnread(unread), [unread]);

  const computerOpen = screen === 'chat' && computer.visible && computer.agentId === activeId;
  // The bot's page is a native view above this one: it has to be told when something is drawn over it.
  const covered = Boolean(overlay || file);
  useEffect(() => void window.halo.computerSuspend(covered), [covered]);
  useEffect(() => {
    if (computer.visible && !computerOpen) void window.halo.computerHide();
  }, [computer.visible, computerOpen]);

  const toggleComputer = useCallback(() => {
    if (!activeId) return;
    if (computerOpen) void window.halo.computerHide();
    else setComputer((cur) => ({ ...cur, agentId: activeId, visible: true }));
  }, [activeId, computerOpen]);

  const openFile = useCallback((path: string, agentId = activeId ?? undefined) => agentId && setFile({ agentId, path }), [activeId]);
  const arrived = useCallback(() => setGoTo(undefined), []);
  const save = useCallback(async (patch: Partial<Settings>) => setSettings(await window.halo.saveSettings(patch)), []);
  const create = useCallback(
    async (input: NewBotInput) => {
      const made = await window.halo.createAgent({
        name: input.name,
        title: input.title ?? '',
        description: input.description ?? '',
        avatar: { color: input.color, face: 0 },
        ...(input.personaId ? { personaId: input.personaId } : {}),
        ...(input.persona ? { persona: input.persona } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      setAgents((cur) => (cur.some((a) => a.id === made.id) ? cur : [made, ...cur]));
      open(made.id);
      return made;
    },
    [open],
  );

  if (!settings) return <div className="app" />;

  if (!settings.onboarded) {
    return (
      <>
        <div className="titlebar" />
        <Setup settings={settings} onSave={save} onDone={() => setScreen('new')} />
      </>
    );
  }

  const nobody = agents.length === 0 && channels.length === 0;
  const details = screen === 'chat' && detailsTab && (agent || channel) ? detailsTab : null;
  const closeOverlay = () => setOverlay(null);

  return (
    <OpenFile.Provider value={openFile}>
      <div className="app">
        <div className="titlebar" />
        {(providerError || confinementError) && (
          <div className="banners">
            {confinementError && (
              <div className="provider-banner" role="alert">
                <WarningIcon size={14} />
                <span title={confinementError}>Bots cannot run commands: {confinementError}. Reinstalling Halo restores it.</span>
              </div>
            )}
            {providerError && (
              <div className="provider-banner" role="status">
                <WarningIcon size={14} />
                <span title={providerError}>{providerError}</span>
                <button className="btn" onClick={() => void window.halo.checkProvider()}>
                  Try again
                </button>
                <button className="btn" data-variant="primary" onClick={() => setOverlay('model')}>
                  Choose a model
                </button>
              </div>
            )}
          </div>
        )}
        <Sidebar
          agents={agents}
          channels={channels}
          activeId={screen === 'chat' ? activeId : null}
          workOpen={screen === 'work'}
          approvals={approvals}
          unread={unread}
          sections={settings.sections}
          onSelect={open}
          onWork={() => setScreen('work')}
          onNew={() => setScreen('new')}
          onNewChannel={async (name, memberIds) => open((await window.halo.createChannel(name, memberIds)).id)}
          onEditProfile={(id) => {
            open(id);
            setDetailsTab('settings');
          }}
          onSaveSections={(sections) => void save({ sections })}
          onMarkUnread={(id) => setUnread((cur) => ({ ...cur, [id]: Math.max(1, cur[id] ?? 0) }))}
          onSearch={() => setOverlay('search')}
          onOpenPlugins={() => setOverlay('plugins')}
          onOpenSettings={() => setOverlay('settings')}
          onAbout={() => setOverlay('about')}
        />

        {screen === 'new' || nobody ? (
          <Onboarding onCreate={create} canCancel={!nobody} onCancel={() => setScreen('chat')} defaultModel={settings.provider.model} />
        ) : screen === 'work' ? (
          <Work agents={agents} approvals={approvals} onOpen={open} />
        ) : computerOpen ? (
          <ComputerPane
            agentId={activeId!}
            name={agent?.name ?? 'The bot'}
            state={computer}
            teaching={teaching?.agentId === activeId ? teaching : null}
            onTeaching={setTeaching}
            control={control[activeId!] ?? HIS}
            onControl={(next) => setControl((cur) => ({ ...cur, [activeId!]: { ...(cur[activeId!] ?? HIS), ...next } }))}
            onClose={() => void window.halo.computerHide()}
          />
        ) : (
          <Chat
            conversationId={activeId ?? ''}
            agent={agent}
            channel={channel}
            members={members}
            allAgents={agents}
            approvals={approvals.filter((a) => (a.channelId ?? a.agentId) === activeId)}
            note={notes[activeId ?? '']}
            computerOpen={computerOpen}
            goTo={goTo}
            onArrived={arrived}
            onToggleComputer={toggleComputer}
            onOpenDetails={() => setDetailsTab((tab) => (tab ? null : 'overview'))}
          />
        )}

        {details && channel && (
          <ChannelDetails channel={channel} members={members} allAgents={agents} onOpen={open} onClose={() => setDetailsTab(null)} onDelete={() => void window.halo.deleteChannel(channel.id)} />
        )}
        {details && agent && (
          <Details
            key={agent.id}
            agent={agent}
            tab={details}
            todos={todos[agent.id] ?? []}
            routines={routines.filter((r) => r.agentId === agent.id)}
            onTab={setDetailsTab}
            onClose={() => setDetailsTab(null)}
            onUpdateAgent={async (patch) => {
              const next = await window.halo.updateAgent(agent.id, patch);
              if (next) setAgents((cur) => cur.map((a) => (a.id === next.id ? next : a)));
            }}
            onDeleteAgent={() => window.halo.deleteAgent(agent.id)}
            onOpenComputer={toggleComputer}
            onOpenFile={openFile}
          />
        )}

        {overlay === 'search' && (
          <SearchModal
            agents={agents}
            channels={channels}
            routines={routines}
            actions={[
              { label: 'New bot', detail: 'Ctrl+N', run: () => setScreen('new') },
              { label: 'Work', detail: 'What every bot is doing', run: () => setScreen('work') },
              { label: 'Local models', detail: 'Start or stop a model on this computer', run: () => setOverlay('model') },
              { label: 'Plugins', detail: 'Services and tools your bots can use', run: () => setOverlay('plugins') },
              { label: 'Settings', detail: 'Ctrl+,', run: () => setOverlay('settings') },
              { label: 'About Halo Bot', run: () => setOverlay('about') },
            ]}
            onClose={closeOverlay}
            onOpen={open}
          />
        )}
        {overlay === 'plugins' && <PluginsModal onClose={closeOverlay} />}
        {overlay === 'about' && <AboutModal onClose={closeOverlay} />}
        {(overlay === 'settings' || overlay === 'model') && <SettingsModal key={overlay} settings={settings} initial={overlay === 'model' ? 'model' : 'general'} onClose={closeOverlay} onSave={save} />}
        {file && <FileViewer agentId={file.agentId} path={file.path} onClose={() => setFile(null)} />}
      </div>
    </OpenFile.Provider>
  );
}
