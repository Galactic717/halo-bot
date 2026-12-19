import type { Launcher, ServerState } from './localserver.ts';

export type AgentStatus = 'idle' | 'working' | 'waiting' | 'sleeping';

export interface AgentAvatar {
  /** A picture the user picked; when set it replaces the drawn face. */
  image?: string;
  color: string; // token name: blue | orange | brown | cyan | purple | magenta | green | red | yellow | gray
  face: number; // 0..8
}

export interface Agent {
  id: string;
  name: string;
  title: string;
  description: string;
  avatar: AgentAvatar;
  notifications: boolean;
  createdAt: number;
  status: AgentStatus;
  lastActivityAt: number;
  pinned?: boolean;
  hidden?: boolean;
  /** Overrides the global model for this bot; empty means use the default. */
  model?: string;
  /** Per-bot override of the global "execution on your computer" setting. */
  localExecution?: 'inherit' | 'ask' | 'allow' | 'never';
  /** Folders on the user's machine this bot may work in without asking each time. */
  allowedPaths?: string[];
  /**
   * Whether this bot asks before WebFetch or its browser opens a site that is not on `allowedDomains`, that
   * the user has not named to it and that is not a search. Off unless the user turns it on, so that a bot
   * looking something up, or at work in the night, does not stop at the first site; on with nothing listed,
   * it asks about every one. The owner's decision, 18 December 2026.
   */
  asksBeforeNewSites?: boolean;
  /** The sites such a bot opens without asking, as host/sites.ts reads them. Kept while the asking is off. */
  allowedDomains?: string[];
  /**
   * Lets this bot's shell reach the network. Off by default: whatever a bot reads — a web page, a
   * file, a plugin's reply — cannot be sent anywhere from its shell. The browser is gated separately.
   */
  boxNetwork?: boolean;
  /**
   * An AG-UI endpoint that runs this bot's turns instead of Halo's own loop.
   *
   * The agent on the other end can be written on any framework. It is offered Halo's toolset and
   * every call it makes comes back through the same approval gate and audit trail, so hosting
   * somebody else's agent does not mean trusting it. Only a person can set this.
   */
  endpoint?: string;
  /** Sent as the Authorization header to that endpoint. Sealed with the OS keychain like the API key. */
  endpointAuth?: string;
  /**
   * Which preset voice this bot uses, from host/personas.ts. Empty means the default colleague.
   * Kept beside `persona` rather than resolved into it, so the picker can show what is selected and
   * a preset that is later reworded reaches the bots already using it.
   */
  personaId?: string;
  /** A voice written by hand. When set it replaces the preset entirely. */
  persona?: string;
}

export interface UsageRow {
  at: number;
  agentId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  seconds: number;
  /** What the provider says the call cost, in USD. Only hosted routers report it. */
  costUsd?: number;
  /** Prompt tokens the server already had from the call before. */
  cachedTokens?: number;
}

export interface Channel {
  id: string;
  name: string;
  memberIds: string[];
  createdAt: number;
  lastActivityAt: number;
}

export type Role = 'user' | 'agent' | 'system';

export interface ToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error' | 'denied';
  startedAt: number;
  endedAt?: number;
  result?: string;
  error?: string;
  /** What a command wrote in the box, by path: the command's own text does not say. */
  files?: string[];
}

export interface WidgetOption {
  label: string;
  value: string;
  style?: 'default' | 'primary' | 'danger';
}

/** A question with buttons, answered by the user; their pick comes back as a normal reply. */
export interface Widget {
  prompt: string;
  options: WidgetOption[];
  allowCustom?: boolean;
  answered?: string;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  body: string;
  updatedAt: number;
  /** One of the skills that come with Halo: the same for every bot, and not the bot's to delete. */
  builtIn?: boolean;
  /** Files beside a skill's SKILL.md, which its body names and ReadSkill reads. */
  files?: string[];
}

/** One line of the plan a bot keeps for a longer job. */
export interface Todo {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** A muted, centered line in the transcript: permissions, routines, memory writes, handoffs. */
export interface SystemEvent {
  kind: 'permission' | 'routine' | 'memory' | 'agent' | 'handoff' | 'note' | 'failure';
  label: string;
  chip?: string;
  /** When the chip is a bot, its avatar is shown next to the name. */
  chipAgentId?: string;
  /** A button on the line. resume lets the bot carry on from where the turn ended. */
  action?: { label: string; kind: 'resume' };
}

export interface Message {
  id: string;
  agentId: string;
  role: Role;
  text: string;
  createdAt: number;
  reactions?: string[];
  fromAgentId?: string; // agent-to-agent delivery
  toAgentId?: string;
  toolCalls?: ToolCallRecord[];
  attachments?: { path: string; name: string; size: number }[];
  images?: { path: string; alt?: string }[];
  widget?: Widget;
  event?: SystemEvent;
}

export type ApprovalSurface =
  | 'external_shell'
  | 'external_read'
  | 'shell'
  | 'browser'
  /** An address fetched or opened that is on the user's own network, or that carries data out. */
  | 'web'
  | 'file_write'
  | 'agent_write'
  /**
   * Changing or running something in the user's automation tool.
   *
   * Its own surface rather than a borrowed one, because the risk is its own shape: an n8n workflow is
   * not a file and not a command, it is a thing that keeps running after the bot has stopped and can
   * reach every service the user connected to it. Borrowing `external_shell` would have made the
   * approval card say "run a command on your computer", which is not what is being approved.
   */
  | 'automation'
  /** A tool of an installed plugin, acting on a service the user connected. */
  | 'plugin';

export interface ApprovalRequest {
  id: string;
  agentId: string;
  agentName: string;
  surface: ApprovalSurface;
  /** Question shown in the dock, phrased like the original: "Allow ... to ...?" */
  question: string;
  summary: string;
  detail: string;
  reason: string;
  createdAt: number;
  /** The command verbatim, when there is one. "Always allow" is scoped to how it starts. */
  command?: string;
  /** What the action does, so the card can say it and a remembered rule can name it. */
  intent?: string;
  /** The file or folder on the user's machine, when there is one. "Always" is scoped to its folder. */
  path?: string;
  /** The room the bot was working in when it asked. */
  channelId?: string;
  /** The address, when the question is about one. */
  url?: string;
  /** The tool that asked, for a remembered rule about a plugin's tool. */
  tool?: string;
  /** The site is not on this bot's list. "Always" puts it there. */
  newSite?: boolean;
}

/**
 * always and never are remembered as a rule; once and no answer only this request.
 * stopped is the user pressing Stop while the card was up: not an opinion about the action.
 */
export type ApprovalDecision = 'always' | 'once' | 'no' | 'never' | 'stopped';

export type RoutineTrigger =
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekdays'; hour: number; minute: number }
  | { kind: 'weekly'; weekday: number; hour: number; minute: number }
  /** Fired by an HTTP POST to Halo's loopback listener rather than by the clock. */
  | { kind: 'webhook'; token: string };

export interface RoutineRun {
  at: number;
  status: 'ok' | 'error';
  note?: string;
}

export interface Routine {
  id: string;
  agentId: string;
  name: string;
  /** What the bot does each time it fires, written to its future self. */
  prompt: string;
  /** A routine can fire on several schedules, like the original's "Add another". */
  triggers: RoutineTrigger[];
  enabled: boolean;
  createdAt: number;
  lastRunAt?: number;
  nextRunAt?: number;
  runs?: RoutineRun[];
  /** Safety valve: a misconfigured routine cannot fire more than this in a day. */
  maxRunsPerDay?: number;
  /**
   * Consecutive failures. A routine that has failed this many times in a row is paused rather than
   * left to fail on a schedule for a week with nobody reading the history.
   */
  failureStreak?: number;
  /**
   * Feeds the routine its own last result on the next run.
   *
   * A watcher that cannot see what it said last time reports the same thing every hour. With this
   * it can say "still down" once and then stay quiet. Borrowed from Hermes's cron continuity.
   */
  continuity?: boolean;
  /** The last thing this routine reported, kept only when `continuity` is on. */
  lastOutput?: string;
}

export interface AutoReviewRule {
  id: string;
  when: string;
  decision: 'allow' | 'ask' | 'deny';
  /** Narrows the rule to one kind of action. Without it the rule is matched on its words alone. */
  surface?: ApprovalSurface;
  /** Narrows the rule to one effect: run_command, write_file, navigate, and so on. */
  intent?: string;
  /**
   * Narrows the rule to commands beginning this way.
   *
   * This is what "Always allow" writes now. A rule that only said "run a command on your computer"
   * matched every later command word for word, so one approval became standing permission to run
   * anything; a prefix keeps the permission to the shape of command that was actually approved.
   */
  commandPrefix?: string;
  /** The rule covers this very command and nothing that merely starts like it. */
  commandExact?: boolean;
  /** Narrows the rule to files in this folder and below. */
  folder?: string;
  /** Narrows the rule to one machine, as host or host:port. */
  host?: string;
  /** Narrows the rule to one tool by name; what "Always allow" writes for a plugin's tool. */
  tool?: string;
  /**
   * A rule written as an expression instead of as fields.
   *
   * `intent == "run_command" && contains(command, "npm publish")`. When present it is the whole
   * test — surface, intent and commandPrefix are ignored, because one rule meaning different things
   * depending on which boxes happen to be filled in is worse than two rules.
   */
  expression?: string;
}

/** One decided action, written before it runs. See host/audit.ts. */
export interface AuditRow {
  at: number;
  agentId: string;
  agentName: string;
  tool: string;
  surface: ApprovalSurface;
  intent?: string;
  summary: string;
  detail: string;
  outcome: 'allowed' | 'refused' | 'failed';
  /** Where the verdict came from: hardline, rule, dangerous, granted, mode, site, review, base. */
  source: string;
  /** The rule or pattern that decided it, when one did. */
  matched?: string;
  /** Set only on a permitted action that then did not succeed. */
  failure?: string;
  /** Present when the decision was recorded but not enforced, because the policy is in dry-run. */
  dryRun?: boolean;
  /** The previous row's `hash`, chaining the trail so an edited or deleted row shows. */
  prev?: string;
  /** SHA-256 over `prev` and this row's other fields. */
  hash?: string;
}

/** What walking the chain found. */
export interface AuditVerdict {
  intact: boolean;
  /** Rows checked, oldest kept generation first. */
  rows: number;
  /** Where it broke, counted from the oldest kept row, and why. */
  brokenAt?: number;
  reason?: string;
}

export interface Settings {
  provider: {
    baseUrl: string;
    apiKey: string;
    model: string;
    /**
     * native: tools go in the request's `tools` field, and a call the model writes into its text is
     * still picked up. content: no `tools` field at all — the catalog goes in the prompt and calls are
     * parsed out of the reply, for servers and small models whose native tool calling is broken.
     * A server that rejects `tools` is switched to content on its own; this forces it from the start.
     */
    toolMode: 'native' | 'content';
    /**
     * full: every tool on the wire and the long prompt. compact: a dozen core tools, FindTool/UseTool
     * for the rest, and a short prompt — what a ~4B model can hold. auto: compact for a model on this
     * machine, full for a hosted one.
     */
    profile: 'auto' | 'full' | 'compact';
    /** OpenRouter only: models to fall back to, in order, when the main one fails. */
    fallbackModels: string[];
    maxSteps: number;
    /** Cheap model for memory extraction and risk review; empty means reuse the main one. */
    helperModel: string;
    /** Tokens of history kept before older turns are folded into a summary; 0 reads the window off the server. */
    contextBudget: number;
    /** Whether a reasoning model thinks before it answers. auto leaves it to the server. */
    thinking: 'auto' | 'on' | 'off';
    /** Send screenshots and attached images to the model. Turn off for text-only models. */
    vision: boolean;
    /** OpenAI-compatible image endpoint; empty disables GenerateImage. */
    imageBaseUrl: string;
    imageModel: string;
  };
  theme: 'system' | 'dark' | 'light';
  /**
   * What language bots answer in. `match` follows the user message by message; anything else is a
   * language name the prompt names outright. See host/personas.ts.
   */
  replyLanguage: string;
  timezone: string;
  localExecution: 'ask' | 'allow' | 'never';
  /** The master switch. With it off nothing is reviewed and nothing is asked. */
  autoReview: boolean;
  /** rules: local rules only. smart: rules plus a model review of risky actions. */
  autoReviewMode: 'rules' | 'smart';
  /**
   * enforce blocks what the policy refuses. dry-run decides and records and lets the work continue.
   *
   * Dry-run is how somebody writes a rule against real work and reads the audit trail before it
   * starts refusing things. A boundary nobody dares switch on is not a boundary. The hardline floor
   * ignores this: it refuses in both modes.
   */
  policyMode: 'enforce' | 'dry-run';
  startAtLogin: boolean;
  onboarded: boolean;
  minimizeToTray: boolean;
  rules: AutoReviewRule[];
  /** endpoint: a SearXNG of the user's own; empty searches in a browser window of Halo's own. */
  webSearch: { enabled: boolean; endpoint: string };
  /**
   * The user's own n8n, so a bot can read, write and fire their automations.
   *
   * n8n is where a lot of people already keep the integrations Halo does not have — a bot that can
   * write an n8n workflow inherits every service they have connected to it, which is a far better
   * trade than growing a connector per vendor. The key is sealed like the model key.
   */
  n8n: { enabled: boolean; baseUrl: string; apiKey: string };
  /** A private Telegram bot of the user's, so the bots here can be reached from a phone. The token is sealed. */
  telegram: { enabled: boolean; token: string };
  /** The user's own llama.cpp launchers: where they are, and which one to bring back up with Halo. */
  localModels: { dir: string; autoStart: boolean; last: string };
  /** Sidebar grouping; anything not listed here shows under the ungrouped bots. */
  sections: { id: string; name: string; agentIds: string[]; collapsed?: boolean }[];
  /** Installed MCP plugins; the shape matches McpServerSpec. */
  plugins: {
    id: string;
    name: string;
    description: string;
    category: string;
    command: string;
    args: string[];
    requires?: { key: string; label: string; hint?: string; placeholder?: string; flag?: string }[];
    setup?: { key: string; label: string; hint?: string; placeholder?: string; flag?: string }[];
    /** Secrets, sealed with the OS keychain before they reach disk. */
    env?: Record<string, string>;
    /** A hosted server's address. With one, command and args are not used. */
    url?: string;
    /** Headers for a remote server, Authorization among them. Sealed the same way. */
    headers?: Record<string, string>;
    /** Non-secret answers appended to the command line. */
    config?: Record<string, string>;
    enabled?: boolean;
    icon?: string;
    featured?: boolean;
    source?: string;
    remote?: boolean;
  }[];
}

/** A file a bot has made or been given, by its path inside the box. */
export interface BoxFile {
  path: string;
  size: number;
  at: number;
}

export type BoxFileBody = { kind: 'text'; text: string; cut: boolean } | { kind: 'image'; dataUrl: string } | { kind: 'other' };

/** The launchers Halo found and what has become of the one it started. */
export interface LocalModels {
  dir: string;
  launchers: Launcher[];
  freeVramMiB: number | null;
  state: ServerState;
}

export interface PhoneStatus {
  state: 'off' | 'connecting' | 'waiting_for_pairing' | 'connected' | 'error';
  botUsername?: string;
  pairingCode?: string;
  pairedName?: string;
  error?: string;
}

/** Everything going on, for one look at all the bots. */
export interface WorkView {
  running: { agentId: string; since: number; plan: Todo[]; tasks: { id: string; kind: string; description: string; seconds: number; steps: number }[] }[];
  next: { routineId: string; agentId: string; name: string; at: number }[];
  recent: { agentId: string; text: string; at: number; ok: boolean }[];
}

/** Everything the renderer needs on boot. */
export interface Snapshot {
  agents: Agent[];
  channels: Channel[];
  settings: Settings;
  routines: Routine[];
  approvals: ApprovalRequest[];
  activeAgentId: string | null;
  /** Whether a bot's shell is really confined to its box; null until the startup probe answers. */
  confinement: { confined: boolean; detail: string } | null;
}

export type HaloEvent =
  | { type: 'agents'; agents: Agent[] }
  | { type: 'message'; message: Message }
  | { type: 'message.patch'; agentId: string; messageId: string; text?: string; reactions?: string[]; widget?: Widget }
  | { type: 'message.removed'; agentId: string; messageId: string }
  | { type: 'todos'; agentId: string; todos: Todo[] }
  | { type: 'local'; state: ServerState }
  | { type: 'phone'; status: PhoneStatus }
  /** The model's reasoning while it streams. Shown live, never stored. */
  | { type: 'thinking'; agentId: string; text: string }
  | { type: 'tool'; agentId: string; messageId: string; call: ToolCallRecord }
  | { type: 'status'; agentId: string; status: AgentStatus; note?: string }
  | { type: 'approval'; approval: ApprovalRequest }
  | { type: 'approval.resolved'; id: string; approved: boolean }
  | { type: 'channels'; channels: Channel[] }
  /** Tray or a notification asking the window to open a particular conversation. */
  | { type: 'focus'; agentId: string }
  | { type: 'teaching'; agentId: string; recording: boolean; seconds: number; steps: number }
  | { type: 'confinement'; confined: boolean; detail: string }
  /** The Linux machine, and while it is being set up the last line of the build. */
  | { type: 'linux'; ready: boolean; possible: boolean; detail: string; building?: string }
  | { type: 'provider'; ok: boolean; baseUrl: string; model: string; error?: string; kind?: 'unreachable' | 'model' }
  | { type: 'routines'; routines: Routine[] }
  | { type: 'settings'; settings: Settings }
  | { type: 'computer'; agentId: string; url: string; title: string; visible: boolean }
  /** Who is driving the bot's browser, and why it asked. */
  | { type: 'control'; agentId: string; holder: 'bot' | 'human'; requested: boolean; instruction?: string }
  | { type: 'audit'; row: AuditRow }
  | { type: 'error'; agentId?: string; message: string };

/** Who has the wheel on one bot's browser. */
export interface ControlState {
  holder: 'bot' | 'human';
  since: number;
  /** True once the bot has asked for help and nobody has taken the wheel yet. */
  requested: boolean;
  /** What the bot needs the person to do, shown on the takeover bar. */
  instruction?: string;
}
