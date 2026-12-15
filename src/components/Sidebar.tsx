import { useState } from 'react';
import type { Agent, ApprovalRequest, Channel, Settings } from '../../host/types';
import { usePreview } from '../conversations';
import { Avatar } from './Avatar';
import { FolderIcon, GearIcon, InfoIcon, PlugIcon, PlusIcon, PowerIcon, SearchIcon, WorkIcon } from './Icons';
import { plain } from './Markdown';
import { clock, Dialog } from './ui';

interface SidebarProps {
  agents: Agent[];
  channels: Channel[];
  activeId: string | null;
  workOpen: boolean;
  approvals: ApprovalRequest[];
  unread: Record<string, number>;
  sections: Settings['sections'];
  onSelect: (id: string) => void;
  onWork: () => void;
  onNew: () => void;
  onNewChannel: (name: string, memberIds: string[]) => Promise<void>;
  onEditProfile: (agentId: string) => void;
  onSearch: () => void;
  onOpenPlugins: () => void;
  onOpenSettings: () => void;
  onAbout: () => void;
  onSaveSections: (sections: Settings['sections']) => void;
  onMarkUnread: (agentId: string) => void;
}

function timeLabel(at: number): string {
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : new Date(at).toLocaleDateString([], { day: '2-digit', month: '2-digit' });
}

/** One conversation in the list. It watches its own last line, so a busy bot redraws its row and no other. */
function Row({
  conversation,
  selected,
  unread,
  approval,
  faces,
  senders,
  onSelect,
  onMenu,
}: {
  conversation: Agent | Channel;
  selected: boolean;
  unread: boolean;
  approval?: ApprovalRequest;
  faces: Agent[];
  /** Who can have spoken last, in a channel. */
  senders?: Agent[];
  onSelect: () => void;
  onMenu?: (x: number, y: number) => void;
}) {
  const last = usePreview(conversation.id);
  const agent = 'status' in conversation ? conversation : undefined;
  const sender = senders?.find((a) => a.id === last?.fromAgentId)?.name;
  const text = last ? plain(last.text).slice(0, 90) : '';
  return (
    <button
      className="agent-row"
      data-selected={selected}
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      {...(onMenu
        ? {
            onContextMenu: (e: React.MouseEvent) => {
              e.preventDefault();
              onMenu(e.clientX, e.clientY);
            },
          }
        : {})}
    >
      {agent ? (
        <Avatar agent={agent} size={32} showStatus />
      ) : (
        <span className="avatar-stack">
          {faces.slice(0, 3).map((face) => (
            <Avatar key={face.id} agent={face} size={22} />
          ))}
        </span>
      )}
      <span className="agent-row__body">
        <span className="agent-row__title">
          <span className="agent-row__name">{conversation.name}</span>
          <span className="agent-row__time">
            {unread && !selected && <span className="unread-dot" role="img" aria-label="Unread" />}
            {timeLabel(last?.at ?? conversation.lastActivityAt)}
          </span>
        </span>
        <span className="agent-row__preview">
          {approval ? (
            <span className="agent-row__pending">Needs your permission: {approval.summary}</span>
          ) : agent?.status === 'working' ? (
            <span className="shimmer">Working…</span>
          ) : (
            (sender ? `${sender}: ` : '') + text || agent?.title || 'No messages yet'
          )}
        </span>
      </span>
    </button>
  );
}

export function Sidebar({
  agents,
  channels,
  activeId,
  workOpen,
  approvals,
  unread,
  sections,
  onSelect,
  onWork,
  onNew,
  onNewChannel,
  onEditProfile,
  onSearch,
  onOpenPlugins,
  onOpenSettings,
  onAbout,
  onSaveSections,
  onMarkUnread,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [channelDraft, setChannelDraft] = useState<{ name: string; members: string[] } | null>(null);
  const [sectionDraft, setSectionDraft] = useState<{ agentId: string; name: string } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ agent: Agent; x: number; y: number } | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);

  const searching = query.trim().length > 0;
  const matches = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase());

  const visibleAgents = agents.filter((a) => matches(a.name) && (!a.hidden || searching));
  const visibleChannels = channels.filter((c) => matches(c.name));
  const pinnedAgents = visibleAgents.filter((a) => a.pinned);
  const unpinned = visibleAgents.filter((a) => !a.pinned);
  const sectioned = new Set(sections.flatMap((s) => s.agentIds));
  const loose = unpinned.filter((a) => !sectioned.has(a.id));
  const working = agents.filter((a) => a.status === 'working').length;

  const without = (agentId: string) => sections.map((section) => ({ ...section, agentIds: section.agentIds.filter((id) => id !== agentId) }));
  const moveToSection = (agentId: string, sectionId: string | null) =>
    onSaveSections(
      without(agentId)
        .map((section) => (section.id === sectionId ? { ...section, agentIds: [...section.agentIds, agentId] } : section))
        .filter((section) => section.agentIds.length > 0),
    );

  const openMenu = (agent: Agent) => (x: number, y: number) => {
    setMoveOpen(false);
    setRowMenu({ agent, x, y });
  };
  const renderAgent = (agent: Agent) => (
    <Row
      key={agent.id}
      conversation={agent}
      selected={agent.id === activeId}
      unread={(unread[agent.id] ?? 0) > 0}
      approval={approvals.find((a) => a.agentId === agent.id && !a.channelId)}
      faces={[agent]}
      onSelect={() => onSelect(agent.id)}
      onMenu={openMenu(agent)}
    />
  );

  return (
    <aside className="sidebar" aria-label="Bots and channels">
      <div className="sidebar__top">
        <div className="menu-anchor">
          <button
            className="icon-button"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="New bot or channel"
            title="New bot or channel"
          >
            <PlusIcon />
          </button>
          {menuOpen && (
            <>
              <div className="menu-scrim" onClick={() => setMenuOpen(false)} />
              <div className="menu" role="menu">
                <button
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onNew();
                  }}
                >
                  New bot
                </button>
                <button
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    setChannelDraft({ name: '', members: [] });
                  }}
                >
                  New channel
                </button>
                <button
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void window.halo.importAgent().then((agent) => agent && onSelect(agent.id));
                  }}
                >
                  Import bot…
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="sidebar__search">
        <SearchIcon />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('');
            if (e.key === 'Enter' && visibleAgents[0]) onSelect(visibleAgents[0].id);
          }}
          placeholder="Find a bot"
          aria-label="Find a bot"
        />
        <button className="sidebar__everywhere" onClick={onSearch} title="Search everything (Ctrl+K)">
          Ctrl K
        </button>
      </div>

      <div className="sidebar__work">
        <button className="footer-row" data-selected={workOpen} aria-current={workOpen ? 'page' : undefined} onClick={onWork}>
          <WorkIcon />
          <span>Work</span>
          {approvals.length > 0 ? (
            <span className="count" data-tone="warn">
              {approvals.length} waiting
            </span>
          ) : (
            working > 0 && <span className="count">{working} running</span>
          )}
        </button>
      </div>

      {pinnedAgents.length > 0 && (
        <div className="pin-grid" aria-label="Pinned bots">
          {pinnedAgents.map((agent) => (
            <button
              key={agent.id}
              className="pin-tile"
              data-selected={agent.id === activeId}
              onClick={() => onSelect(agent.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                openMenu(agent)(e.clientX, e.clientY);
              }}
              aria-label={agent.name}
            >
              <Avatar agent={agent} size={36} showStatus />
              <span className="pin-tile__name">
                {agent.status === 'working' ? <span className="shimmer">Working…</span> : agent.name}
              </span>
              {(unread[agent.id] ?? 0) > 0 && agent.id !== activeId && <span className="unread-dot pin-tile__dot" />}
            </button>
          ))}
        </div>
      )}

      <div className="sidebar__list" aria-label="Agent list">
        {visibleAgents.length === 0 && visibleChannels.length === 0 && <p className="sidebar__empty">{searching ? 'No bot with that name' : 'No bots yet'}</p>}

        {visibleChannels.map((channel) => {
          const faces = channel.memberIds.flatMap((id) => agents.find((a) => a.id === id) ?? []);
          return (
            <Row
              key={channel.id}
              conversation={channel}
              selected={channel.id === activeId}
              unread={(unread[channel.id] ?? 0) > 0}
              approval={approvals.find((a) => a.channelId === channel.id)}
              faces={faces}
              senders={faces}
              onSelect={() => onSelect(channel.id)}
            />
          );
        })}

        {sections.map((section) => {
          const members = section.agentIds
            .map((id) => unpinned.find((a) => a.id === id))
            .filter((a): a is Agent => Boolean(a));
          if (members.length === 0) return null;
          return (
            <div className="sidebar__section" key={section.id}>
              <button
                className="sidebar__section-head"
                onClick={() => onSaveSections(sections.map((s) => (s.id === section.id ? { ...s, collapsed: !s.collapsed } : s)))}
                aria-label={`Toggle ${section.name}`}
              >
                <span className="chevron" data-collapsed={Boolean(section.collapsed)}>
                  ›
                </span>
                <span>{section.name}</span>
                <span className="sidebar__section-count">{members.length}</span>
              </button>
              {!section.collapsed && members.map(renderAgent)}
            </div>
          );
        })}

        {loose.map(renderAgent)}
      </div>

      {rowMenu && (
        <>
          <div
            className="menu-scrim"
            onClick={() => setRowMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setRowMenu(null);
            }}
          />
          <div
            className="menu"
            role="menu"
            // Kept inside the window: opened near the bottom, its last items used to be below the edge.
            style={{ position: 'fixed', top: Math.max(8, Math.min(rowMenu.y, window.innerHeight - 330)), left: Math.min(rowMenu.x, 200), right: 'auto' }}
          >
            <button
              role="menuitem"
              onClick={() => {
                void window.halo.updateAgent(rowMenu.agent.id, { pinned: !rowMenu.agent.pinned });
                setRowMenu(null);
              }}
            >
              {rowMenu.agent.pinned ? 'Unpin' : 'Pin'}
            </button>
            <div className="menu-anchor">
              <button role="menuitem" onClick={() => setMoveOpen((v) => !v)}>
                Move to section ›
              </button>
              {moveOpen && (
                <div className="menu menu--sub" role="menu">
                  {sections.map((section) => (
                    <button
                      key={section.id}
                      role="menuitem"
                      onClick={() => {
                        moveToSection(rowMenu.agent.id, section.id);
                        setRowMenu(null);
                        setMoveOpen(false);
                      }}
                    >
                      {section.name}
                    </button>
                  ))}
                  <button
                    role="menuitem"
                    onClick={() => {
                      setSectionDraft({ agentId: rowMenu.agent.id, name: '' });
                      setRowMenu(null);
                      setMoveOpen(false);
                    }}
                  >
                    New section…
                  </button>
                  <button
                    role="menuitem"
                    onClick={() => {
                      moveToSection(rowMenu.agent.id, null);
                      setRowMenu(null);
                      setMoveOpen(false);
                    }}
                  >
                    Remove from section
                  </button>
                </div>
              )}
            </div>
            <button
              role="menuitem"
              onClick={() => {
                onEditProfile(rowMenu.agent.id);
                setRowMenu(null);
              }}
            >
              Edit profile
            </button>
            <button
              role="menuitem"
              onClick={() => {
                void window.halo.duplicateAgent(rowMenu.agent.id);
                setRowMenu(null);
              }}
            >
              Duplicate
            </button>
            <button
              role="menuitem"
              onClick={() => {
                void window.halo.exportAgent(rowMenu.agent.id);
                setRowMenu(null);
              }}
            >
              Export bot…
            </button>
            <button
              role="menuitem"
              onClick={() => {
                onMarkUnread(rowMenu.agent.id);
                setRowMenu(null);
              }}
            >
              Mark as unread
            </button>
            <button
              role="menuitem"
              onClick={() => {
                void navigator.clipboard.writeText(rowMenu.agent.id);
                setRowMenu(null);
              }}
            >
              Copy bot id
            </button>
            <button
              role="menuitem"
              onClick={() => {
                void window.halo.updateAgent(rowMenu.agent.id, { hidden: !rowMenu.agent.hidden });
                setRowMenu(null);
              }}
            >
              {rowMenu.agent.hidden ? 'Show in sidebar' : 'Hide from sidebar'}
            </button>
            <button
              role="menuitem"
              data-danger="true"
              onClick={() => {
                if (window.confirm(`Delete ${rowMenu.agent.name} and all of its history?`)) {
                  void window.halo.deleteAgent(rowMenu.agent.id);
                }
                setRowMenu(null);
              }}
            >
              Delete
            </button>
          </div>
        </>
      )}

      {sectionDraft && (
        <Dialog label="New section" className="modal--small" onClose={() => setSectionDraft(null)}>
          <form
            className="modal__body"
            onSubmit={(e) => {
              e.preventDefault();
              const name = sectionDraft.name.trim();
              if (!name) return;
              onSaveSections([...without(sectionDraft.agentId).filter((s) => s.agentIds.length > 0), { id: crypto.randomUUID(), name, agentIds: [sectionDraft.agentId] }]);
              setSectionDraft(null);
            }}
          >
            <h2>New section</h2>
            <div className="field">
              <label htmlFor="section-name">Name</label>
              <input id="section-name" className="input" autoFocus value={sectionDraft.name} placeholder="Work" onChange={(e) => setSectionDraft({ ...sectionDraft, name: e.target.value })} />
            </div>
            <div className="approval__actions">
              <button className="btn" data-variant="primary" disabled={!sectionDraft.name.trim()}>
                Create
              </button>
              <button type="button" className="btn" onClick={() => setSectionDraft(null)}>
                Cancel
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {channelDraft && (
        <Dialog label="New channel" className="modal--small" onClose={() => setChannelDraft(null)}>
          <form
            className="modal__body"
            onSubmit={(e) => {
              e.preventDefault();
              if (!channelDraft.name.trim() || channelDraft.members.length === 0) return;
              void onNewChannel(channelDraft.name.trim(), channelDraft.members);
              setChannelDraft(null);
            }}
          >
            <h2>New channel</h2>
            <div className="field">
              <label htmlFor="channel-name">Name</label>
              <input id="channel-name" className="input" autoFocus value={channelDraft.name} placeholder="Ops Room" onChange={(e) => setChannelDraft({ ...channelDraft, name: e.target.value })} />
            </div>
            <div className="field">
              <label>Bots</label>
              <div className="card">
                {agents.map((agent) => (
                  <label className="member-row" key={agent.id}>
                    <input
                      type="checkbox"
                      checked={channelDraft.members.includes(agent.id)}
                      onChange={(e) =>
                        setChannelDraft({ ...channelDraft, members: e.target.checked ? [...channelDraft.members, agent.id] : channelDraft.members.filter((id) => id !== agent.id) })
                      }
                    />
                    <Avatar agent={agent} size={22} />
                    <span>{agent.name}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="approval__actions">
              <button className="btn" data-variant="primary" disabled={!channelDraft.name.trim() || channelDraft.members.length === 0}>
                Create
              </button>
              <button type="button" className="btn" onClick={() => setChannelDraft(null)}>
                Cancel
              </button>
            </div>
          </form>
        </Dialog>
      )}

      <div className="sidebar__footer">
        <button className="footer-row" onClick={onOpenPlugins}>
          <PlugIcon />
          <span>Plugins</span>
        </button>

        <div className="menu-anchor">
          <button className="footer-row" aria-expanded={accountOpen} onClick={() => setAccountOpen((v) => !v)}>
            <GearIcon />
            <span>Settings and more</span>
          </button>
          {accountOpen && (
            <>
              <div className="menu-scrim" onClick={() => setAccountOpen(false)} />
              <div className="menu menu--up" role="menu">
                <button
                  role="menuitem"
                  onClick={() => {
                    setAccountOpen(false);
                    onOpenSettings();
                  }}
                >
                  <GearIcon size={14} /> Settings
                </button>
                <button
                  role="menuitem"
                  onClick={() => {
                    setAccountOpen(false);
                    void window.halo.openDataDir();
                  }}
                >
                  <FolderIcon size={14} /> Open data folder
                </button>
                <button
                  role="menuitem"
                  onClick={() => {
                    setAccountOpen(false);
                    onAbout();
                  }}
                >
                  <InfoIcon size={14} /> About Halo Bot
                </button>
                <button role="menuitem" data-danger="true" onClick={() => void window.halo.quit()}>
                  <PowerIcon size={14} /> Quit
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </aside>
  );
}
