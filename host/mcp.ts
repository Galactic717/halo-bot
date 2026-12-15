import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolSchema } from './provider.ts';
import { log } from './log.ts';
import { CLIENT_INFO, NeedsSignIn, RemoteMcp, type RemoteSpec } from './mcp-http.ts';
import type { RemoteAuth } from './mcp-oauth.ts';
import { pluginOnlyReads, type ToolHints } from './risk.ts';
import { killTree } from './tools/core.ts';

/** A value the user supplies when installing, either as an env var or as a command argument. */
export interface McpField {
  key: string;
  label: string;
  hint?: string;
  placeholder?: string;
  /** Argument form only: the flag this value follows, e.g. "--token". Bare values are positional. */
  flag?: string;
  /**
   * Asked for, but not insisted on.
   *
   * Some servers are two servers in one — n8n-mcp serves node documentation with no credential at all
   * and workflow management with one — and treating every declared field as mandatory blocks the free
   * half behind the paid one. The field still appears in Setup; it just does not hold the install.
   */
  optional?: boolean;
}

export interface McpServerSpec {
  id: string;
  name: string;
  description: string;
  category: string;
  command: string;
  args: string[];
  /** Secrets the server reads from its environment; the user fills them in when installing. */
  requires?: McpField[];
  /** Non-secret values appended to the command line — a folder, a database, a URL. */
  setup?: McpField[];
  /** Filled from the user's answers at install time. */
  env?: Record<string, string>;
  /** Answers to `setup`, keyed the same way. */
  config?: Record<string, string>;
  enabled?: boolean;
  /** simple-icons slug for the brand mark; without one the tile falls back to a monogram. */
  icon?: string;
  /** Shown on the marketplace shelf and under the Featured chip. */
  featured?: boolean;
  /** npm page or vendor documentation, linked as "View Source". */
  source?: string;
  /** Hosted by somebody else rather than run here. */
  remote?: boolean;
  /** A hosted server's address. With one, command and args are not used. */
  url?: string;
  /** Sent with every request to it. Sealed at rest. */
  headers?: Record<string, string>;
}

/** Everything a spec needs before it can start. */
export function missingFields(spec: McpServerSpec): McpField[] {
  const missing: McpField[] = [];
  for (const field of spec.requires ?? []) if (!field.optional && !spec.env?.[field.key]?.trim()) missing.push(field);
  for (const field of spec.setup ?? []) if (!field.optional && !spec.config?.[field.key]?.trim()) missing.push(field);
  return missing;
}

/** The full command line, with the user's setup answers appended in declaration order. */
export function specArgs(spec: McpServerSpec): string[] {
  const extra: string[] = [];
  for (const field of spec.setup ?? []) {
    const value = spec.config?.[field.key]?.trim();
    if (!value) continue;
    if (field.flag) extra.push(field.flag);
    extra.push(value);
  }
  return [...spec.args, ...extra];
}

export interface McpServerStatus {
  id: string;
  name: string;
  state: 'stopped' | 'starting' | 'ready' | 'error' | 'needs_sign_in';
  toolCount: number;
  error?: string;
  /** It lives on somebody else's server, so it can be signed in to and out of. */
  hosted?: boolean;
}

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The server's own hints about what the tool does. */
  annotations?: ToolHints;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** The first start of a plugin downloads it. */
const START_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 120_000;
const MAX_LINE = 32 * 1024 * 1024;

/** One MCP server over stdio, speaking newline-delimited JSON-RPC 2.0. */
class McpClient {
  private spec: McpServerSpec;
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = '';
  tools: McpTool[] = [];
  state: McpServerStatus['state'] = 'stopped';
  error?: string;

  constructor(spec: McpServerSpec) {
    this.spec = spec;
  }

  /** Starting, for whoever needs it meanwhile to wait on. */
  private starting: Promise<void> | null = null;

  start(): Promise<void> {
    if (this.state === 'ready') return Promise.resolve();
    return (this.starting ??= this.launch().finally(() => (this.starting = null)));
  }

  private async launch(): Promise<void> {
    this.state = 'starting';
    delete this.error;
    try {
      const launch = resolveLaunch(this.spec);
      /*
       * The whole environment, unlike `shellEnvironment()` in host/tools.ts — and on purpose.
       *
       * That allow-list exists because a bot writes the command and a bot can be talked into printing
       * `env`. A plugin is the opposite case: the user chose it, installed it, and gave it its
       * credentials, and the published servers genuinely read things an allow-list would have to
       * guess at — a proxy, a CA bundle, a home directory, whatever their SDK looks for. Halo's own
       * secrets are not in here to leak: the API key and the plugin credentials are decrypted into
       * this process's memory, never into its environment.
       */
      this.child = spawn(launch.file, launch.args, {
        env: { ...process.env, ...launch.env, ...(this.spec.env ?? {}) },
        windowsHide: true,
        ...(launch.shell ? { shell: true } : {}),
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      this.fail(String((error as Error).message ?? error));
      return;
    }

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      // Servers chat on stderr; only remember it if we end up failing.
      this.error = String(chunk).slice(-400);
    });
    const child = this.child;
    // Stopped or replaced while it was still coming up: what happens to it says nothing about the plugin.
    const current = () => this.child === child;
    this.child.on('exit', (code) => {
      // Stopped on purpose, or replaced by a newer process: not a failure of this one.
      if (!current() || this.state === 'error') return;
      // What it printed on the way out is the reason; the code alone never is.
      this.fail(this.error ? `it exited with code ${code}: ${this.error.trim().split('\n').slice(-3).join(' ')}` : `it exited with code ${code}`);
    });
    this.child.stdin.on('error', () => {
      /* the server went away between two writes; the exit handler says so */
    });
    this.child.on('error', (err) => {
      if (current()) this.fail(String(err.message));
    });

    try {
      await this.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: CLIENT_INFO,
      });
      this.notify('notifications/initialized', {});
      this.tools = [];
      let cursor: string | undefined;
      // Paged, with an end: a server that never stops handing out cursors is not worth waiting for.
      for (let page = 0; page < 20; page++) {
        const listed = (await this.request('tools/list', cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string };
        this.tools.push(...(listed.tools ?? []));
        cursor = listed.nextCursor;
        if (!cursor) break;
      }
      if (current()) this.state = 'ready';
    } catch (error) {
      if (current()) this.fail(String((error as Error).message ?? error));
    }
  }

  private fail(message: string) {
    this.state = 'error';
    this.error = message;
    this.rejectAll(message);
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.state = 'stopped';
    this.tools = [];
    // Whoever is waiting for an answer hears now, not at the timeout; npx leaves its server running unless the tree goes.
    this.rejectAll('the plugin was stopped');
    if (child) killTree(child);
  }

  private rejectAll(message: string) {
    for (const [, pending] of this.pending) pending.reject(new Error(message));
    this.pending.clear();
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE) {
      this.buffer = '';
      this.fail('it sent a message too large to read');
      return;
    }
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const id = message.id as number | undefined;
      if (typeof message.method === 'string') {
        // The server asking Halo something. Its ids are its own: matched against ours, a ping used to
        // answer whichever of our calls happened to have the same number, with nothing.
        if (id !== undefined) {
          this.send({ jsonrpc: '2.0', id, ...(message.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Halo does not offer this' } }) });
        }
        continue;
      }
      if (id === undefined) continue;
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.pending.delete(id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error).slice(0, 300)));
      else pending.resolve(message.result);
    }
  }

  private send(payload: Record<string, unknown>) {
    this.child?.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private notify(method: string, params: Record<string, unknown>) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = START_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const giveUp = (why: string) => {
        if (!this.pending.delete(id)) return;
        settle();
        this.notify('notifications/cancelled', { requestId: id, reason: why });
        reject(new Error(`${method} ${why}`));
      };
      const onAbort = () => giveUp('was stopped');
      const timer = setTimeout(() => giveUp('timed out'), timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PluginOutput> {
    return readToolResult(await this.request('tools/call', { name, arguments: args }, CALL_TIMEOUT_MS, signal));
  }
}

/** What a plugin's tool gave back. */
export interface PluginOutput {
  text: string;
  isError: boolean;
  images: { mimeType: string; data: string }[];
}

/** A tool result as text the model reads and pictures it can look at. */
export function readToolResult(raw: unknown): PluginOutput {
  const result = (raw ?? {}) as { content?: { type?: string; text?: string; data?: string; mimeType?: string; uri?: string; name?: string }[]; structuredContent?: unknown; isError?: boolean };
  const images: PluginOutput['images'] = [];
  const lines = (result.content ?? []).map((part) => {
    if (part.type === 'text') return part.text ?? '';
    if (part.type === 'image' && part.data) {
      images.push({ mimeType: part.mimeType ?? 'image/png', data: part.data });
      return '';
    }
    return `[${part.type ?? 'something'}${part.name || part.uri ? `: ${part.name ?? part.uri}` : ''}]`;
  });
  const text = lines.filter(Boolean).join('\n').trim();
  const structured = !text && result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : '';
  return { text: text || structured || (images.length ? 'It sent a picture.' : '(no output)'), isError: result.isError === true, images };
}

/** A hosted server, behind the same few calls as one that runs here. */
class RemoteClient {
  private remote: RemoteMcp;
  private spec: RemoteSpec;
  private auth: RemoteAuth | null;
  private challenge: NeedsSignIn['challenge'] = {};
  tools: McpTool[] = [];
  state: McpServerStatus['state'] = 'stopped';
  error?: string;

  constructor(spec: RemoteSpec, auth: RemoteAuth | null) {
    this.spec = spec;
    this.auth = auth;
    this.remote = new RemoteMcp(spec, auth);
  }

  private starting: Promise<void> | null = null;

  start(): Promise<void> {
    if (this.state === 'ready' || this.state === 'needs_sign_in') return Promise.resolve();
    return (this.starting ??= this.open().finally(() => (this.starting = null)));
  }

  private opening = new AbortController();

  private async open(): Promise<void> {
    this.state = 'starting';
    delete this.error;
    const { signal } = (this.opening = new AbortController());
    try {
      await this.remote.connect(AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]));
      // Paused while it was connecting: it stays paused.
      if (signal.aborted) return void this.remote.close().catch(() => {});
      this.tools = this.remote.tools;
      this.state = 'ready';
    } catch (error) {
      if (!signal.aborted) this.failed(error);
    }
  }

  private failed(error: unknown) {
    if (error instanceof NeedsSignIn) {
      this.challenge = error.challenge;
      this.state = 'needs_sign_in';
      this.error = 'it needs you to sign in';
      return;
    }
    this.state = 'error';
    this.error = String((error as Error).message ?? error);
  }

  /** Opens the service's own sign-in page in the user's browser and comes back with the tools. */
  async signIn(): Promise<void> {
    if (!this.auth) throw new Error('signing in is not available here');
    await this.auth.signIn(this.spec, this.challenge);
    this.state = 'stopped';
    await this.start();
  }

  async signOut(): Promise<void> {
    await this.auth?.signOut(this.spec);
    this.stop();
  }

  stop() {
    this.opening.abort();
    this.state = 'stopped';
    this.tools = [];
    void this.remote.close().catch(() => {});
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PluginOutput> {
    try {
      return await this.remote.call(name, args, signal);
    } catch (error) {
      if (!(error instanceof NeedsSignIn)) throw error;
      this.failed(error);
      return { text: 'The sign-in for this service has run out. Ask the user to sign in again under Plugins.', isError: true, images: [] };
    }
  }
}

/** Where a hosted plugin is and what to send along, also for one installed back when mcp-remote carried it. */
export function remoteSpec(spec: McpServerSpec): RemoteSpec | undefined {
  if (spec.url) {
    // `Bearer ${TOKEN}`: the value itself is kept once, sealed, among the answers given at install.
    const headers = Object.fromEntries(Object.entries(spec.headers ?? {}).map(([name, value]) => [name, value.replace(/\$\{(\w+)\}/g, (_, key: string) => spec.env?.[key] ?? '')]));
    return { id: spec.id, url: spec.url, ...(spec.headers ? { headers } : {}) };
  }
  const at = spec.args.indexOf('mcp-remote');
  const url = at < 0 ? undefined : spec.args[at + 1];
  if (!url) return undefined;
  const pairs = spec.args.flatMap((arg, i) => (spec.args[i - 1] === '--header' && arg.includes(':') ? [[arg.slice(0, arg.indexOf(':')), arg.slice(arg.indexOf(':') + 1).trim()]] : []));
  return { id: spec.id, url, ...(pairs.length ? { headers: Object.fromEntries(pairs) as Record<string, string> } : {}) };
}

const TOOL_PREFIX = 'mcp__';

/** Owns every installed plugin, starts them on demand and exposes their tools to the bots. */
export class McpManager {
  private clients = new Map<string, McpClient | RemoteClient>();
  private getSpecs: () => McpServerSpec[];
  private auth: RemoteAuth | null;

  constructor(getSpecs: () => McpServerSpec[], auth: RemoteAuth | null = null) {
    this.getSpecs = getSpecs;
    this.auth = auth;
  }

  private client(spec: McpServerSpec): McpClient | RemoteClient {
    let client = this.clients.get(spec.id);
    if (!client) {
      const hosted = remoteSpec(spec);
      client = hosted ? new RemoteClient(hosted, this.auth) : new McpClient(spec);
      this.clients.set(spec.id, client);
    }
    return client;
  }

  /** Starts every enabled plugin; safe to call repeatedly. */
  async startAll(): Promise<void> {
    await Promise.all(
      this.getSpecs()
        .filter((spec) => spec.enabled !== false)
        // One plugin that will not start must not stop the others; its status says why, and so
        // does the log.
        .map((spec) =>
          this.client(spec)
            .start()
            .catch((error: unknown) => log('warn', 'plugin.start_failed', { plugin: spec.id, error: error instanceof Error ? error : String(error) })),
        ),
    );
  }

  stop(id: string) {
    this.clients.get(id)?.stop();
    this.clients.delete(id);
  }

  /** Signs in to a hosted plugin, in the user's browser. */
  async signIn(id: string): Promise<void> {
    const spec = this.getSpecs().find((s) => s.id === id);
    const client = spec && this.client(spec);
    if (!(client instanceof RemoteClient)) throw new Error('This plugin has no sign-in.');
    await client.signIn();
  }

  async signOut(id: string): Promise<void> {
    const client = this.clients.get(id);
    if (client instanceof RemoteClient) return client.signOut();
    // Paused, it has no client, and its tokens are in the vault all the same.
    const spec = this.getSpecs().find((s) => s.id === id);
    const remote = spec && remoteSpec(spec);
    if (remote) await this.auth?.signOut(remote);
  }

  stopAll() {
    for (const [, client] of this.clients) client.stop();
    this.clients.clear();
  }

  statuses(): McpServerStatus[] {
    return this.getSpecs().map((spec) => {
      const client = this.clients.get(spec.id);
      return {
        id: spec.id,
        name: spec.name,
        state: spec.enabled === false ? 'stopped' : client?.state ?? 'stopped',
        toolCount: client?.tools.length ?? 0,
        // stderr chatter is only interesting when the server actually failed
        ...((client?.state === 'error' || client?.state === 'needs_sign_in') && client.error ? { error: client.error } : {}),
        ...(remoteSpec(spec) ? { hosted: true } : {}),
      };
    });
  }

  /** Every ready plugin tool, namespaced so it cannot collide with a built-in. */
  toolSchemas(): ToolSchema[] {
    const out: ToolSchema[] = [];
    for (const spec of this.getSpecs()) {
      if (spec.enabled === false) continue;
      const client = this.clients.get(spec.id);
      if (!client || client.state !== 'ready') continue;
      for (const tool of client.tools) {
        out.push({
          name: `${TOOL_PREFIX}${spec.id}__${tool.name}`.replace(/[^a-zA-Z0-9_]/g, '_'),
          description: `[${spec.name}] ${tool.description ?? tool.name}`,
          parameters: (tool.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
        });
      }
    }
    return out;
  }

  isPluginTool(name: string): boolean {
    return name.startsWith(TOOL_PREFIX);
  }

  /** The plugin and tool behind a namespaced name, and whether the call only looks something up. */
  describe(name: string): { plugin: string; tool: string; readOnly: boolean } | undefined {
    for (const spec of this.getSpecs()) {
      const prefix = `${TOOL_PREFIX}${spec.id}__`.replace(/[^a-zA-Z0-9_]/g, '_');
      if (!name.startsWith(prefix)) continue;
      const tool = this.clients.get(spec.id)?.tools.find((t) => `${prefix}${t.name}`.replace(/[^a-zA-Z0-9_]/g, '_') === name);
      if (tool) return { plugin: spec.name, tool: tool.name, readOnly: pluginOnlyReads(tool.name, tool.annotations) };
    }
    return undefined;
  }

  /**
   * Past this many plugin tools, their schemas stop travelling in every prompt and the bot looks them
   * up instead. Ported from Grok Bot's `grok_bot_dynamic_tools`
   * (docs/GROK_BOT_0.24_0.27_TEARDOWN.md §7): for a local model with an 8k window this is not a saving,
   * it is the difference between the model seeing its instructions and silently losing them. Eight is
   * roughly where a couple of installed servers stop being free.
   */
  static readonly INLINE_LIMIT = 8;

  /** The two meta-tools that replace inlined schemas once there are too many to carry. */
  metaSchemas(): ToolSchema[] {
    const names = this.getSpecs()
      .filter((spec) => spec.enabled !== false)
      .map((spec) => spec.name)
      .join(', ');
    return [
      {
        name: 'ListPluginTools',
        description: `List the tools the installed plugins expose, with their arguments. Installed: ${names || 'none'}. Call this before CallPluginTool so you use a real name and real arguments.`,
        parameters: {
          type: 'object',
          properties: {
            plugin: { type: 'string', description: 'Optional: only this plugin, by name or id.' },
          },
        },
      },
      {
        name: 'CallPluginTool',
        description: 'Call one plugin tool by the exact name ListPluginTools gave you.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            arguments: { type: 'object', description: 'The tool’s arguments, matching its schema.' },
          },
          required: ['name'],
        },
      },
    ];
  }

  /** Names, descriptions and argument shapes, rendered for ListPluginTools. */
  catalogue(filter?: string): string {
    const wanted = (filter ?? '').trim().toLowerCase();
    const out: string[] = [];
    for (const spec of this.getSpecs()) {
      if (spec.enabled === false) continue;
      if (wanted && !spec.name.toLowerCase().includes(wanted) && !spec.id.toLowerCase().includes(wanted)) continue;
      const client = this.clients.get(spec.id);
      if (!client || client.state !== 'ready') {
        out.push(`${spec.name}: ${client?.state ?? 'stopped'}${client?.error ? ` — ${client.error}` : ''}`);
        continue;
      }
      out.push(`${spec.name}:`);
      for (const tool of client.tools) {
        const name = `${TOOL_PREFIX}${spec.id}__${tool.name}`.replace(/[^a-zA-Z0-9_]/g, '_');
        const schema = (tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] }) ?? {};
        const args = Object.keys(schema.properties ?? {});
        const required = new Set(schema.required ?? []);
        const shape = args.length ? `(${args.map((a) => (required.has(a) ? a : `${a}?`)).join(', ')})` : '()';
        out.push(`  ${name}${shape} — ${(tool.description ?? '').split('\n')[0]?.slice(0, 160) ?? ''}`);
      }
    }
    return out.join('\n') || 'No plugins are installed.';
  }

  /** What one plugin currently exposes, for its detail page. Empty until the server is ready. */
  tools(id: string): { name: string; description: string }[] {
    const client = this.clients.get(id);
    if (!client || client.state !== 'ready') return [];
    return client.tools.map((tool) => ({ name: tool.name, description: tool.description ?? '' }));
  }

  /** Starts one plugin on demand and reports where it got to. */
  async startOne(id: string): Promise<McpServerStatus | undefined> {
    const spec = this.getSpecs().find((s) => s.id === id);
    if (!spec) return undefined;
    await this.client(spec).start().catch(() => {});
    return this.statuses().find((s) => s.id === id);
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PluginOutput> {
    const refuse = (text: string): PluginOutput => ({ text, isError: true, images: [] });
    for (const spec of this.getSpecs()) {
      const prefix = `${TOOL_PREFIX}${spec.id}__`.replace(/[^a-zA-Z0-9_]/g, '_');
      if (!name.startsWith(prefix)) continue;
      if (spec.enabled === false) return refuse(`The user has paused the plugin ${spec.name}.`);
      const client = this.client(spec);
      if (client.state !== 'ready') await client.start();
      if (client.state !== 'ready') return refuse(`Plugin ${spec.name} is not running: ${client.error ?? 'unknown error'}`);
      const toolName = client.tools.find((t) => `${prefix}${t.name}`.replace(/[^a-zA-Z0-9_]/g, '_') === name)?.name;
      if (!toolName) return refuse(`Plugin ${spec.name} has no tool matching ${name}.`);
      return client.callTool(toolName, args, signal);
    }
    return refuse(`No plugin owns the tool ${name}.`);
  }
}

const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';

/**
 * Windows cannot spawn a .cmd without a shell, and a shell means the arguments are concatenated.
 * Running npx's own script through this process's node avoids both problems; the shell is only a fallback.
 */
function resolveLaunch(spec: McpServerSpec): { file: string; args: string[]; env: Record<string, string>; shell: boolean } {
  const args = specArgs(spec);
  const isNpx = /^npx(\.cmd)?$/i.test(spec.command);
  if (!isNpx) return { file: spec.command, args, env: {}, shell: false };

  const fromPath = (process.env.PATH ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .filter(Boolean)
    .flatMap((dir) => [
      join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
      join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    ]);

  const candidates = [
    ...(process.env.NPX_CLI_JS ? [process.env.NPX_CLI_JS] : []),
    join(process.env.APPDATA ?? '', 'npm', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(process.env.ProgramFiles ?? '', 'nodejs', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(process.execPath, '..', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    ...fromPath,
  ];
  const cli = candidates.find((path) => path && existsSync(path));
  if (!cli) return { file: spec.command, args, env: {}, shell: process.platform === 'win32' };

  return { file: process.execPath, args: [cli, ...args], env: { ELECTRON_RUN_AS_NODE: '1' }, shell: false };
}

export { NPX };
