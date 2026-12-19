// What every tool module shares: the context a tool runs in, and the helpers that confine it.
import { spawn, type ChildProcess } from 'node:child_process';
import { boxHelper, confinementProblem } from '../box.ts';
import { pathInBox } from '../boxfile.ts';
import { closeSync, existsSync, mkdirSync, openSync, readSync } from 'node:fs';
import { unnamed } from '../policy.ts';
import type { Store } from '../store.ts';
import type { Agent, ApprovalRequest, HaloEvent, Message, SystemEvent } from '../types.ts';
import type { ToolSchema } from '../provider.ts';
import type { MemoryStore } from '../memory.ts';
import type { SkillStore } from '../skills.ts';
import type { PageControl } from '../risk.ts';
// Type-only on the way back (scheduler imports Runner as a type), so this is not a runtime cycle.
import type { Widget } from '../types.ts';

export interface ComputerPort {
  ensure(agentId: string): Promise<void>;
  /** Shows the screen to the user so they can sign in or take over. */
  handOver(agentId: string, instruction: string): Promise<void>;
  navigate(agentId: string, url: string): Promise<{ url: string; title: string; /** What the server answered, when it did. */ status?: number; /** What else the bot has to know. */ note?: string }>;
  /** The page the bot's browser is on; empty when it has none. */
  address(agentId: string): string;
  act(agentId: string, action: string, params: Record<string, unknown>): Promise<string>;
  /** Searches the web in a window of Halo's own, apart from every bot's logins. 'blocked' when the engines want a person. */
  search(query: string): Promise<{ title: string; url: string; snippet: string }[] | 'blocked'>;
  readPage(agentId: string): Promise<string>;
  screenshot(agentId: string): Promise<string>;
  /** The page's controls, each with an opaque ref this process resolves later. */
  snapshot(agentId: string): Promise<string>;
  /** The same list, with a picture that has every ref drawn on it. */
  look(agentId: string): Promise<{ text: string; path: string }>;
  /**
   * The control an action is about to land on — a ref, a selector, or what has the keyboard — read off
   * the page itself, for the approval card and the trail. Undefined when there is no such control.
   */
  describeTarget(agentId: string, target: { ref?: string; selector?: string; x?: number; y?: number }): Promise<PageControl | undefined>;
}

export interface RunnerPort {
  createAgent(input: { name: string; title?: string; description?: string; color?: string; face?: number }): Agent;
  updateAgent(id: string, patch: Partial<Agent>): Agent | undefined;
  deliverToAgent(fromAgentId: string, toAgentId: string, text: string): void;
  postToRoom(channelId: string, fromAgentId: string, text: string): void;
  dispatchSubagent(parentAgentId: string, kind: 'browser' | 'research' | 'shell', description: string, prompt: string): string;
  checkSubagent(id: string): string;
  messageSubagent(id: string, text: string): string;
  stopSubagent(id: string): string;
}

export interface ToolContext {
  agentId: string;
  /** Where this is being said: the room, or the bot's own chat. */
  conversationId: string;
  store: Store;
  emit: (event: HaloEvent) => void;
  sendMessage: (text: string, images?: { path: string; alt?: string }[]) => Message;
  systemEvent: (event: SystemEvent) => void;
  computer: ComputerPort;
  runner: RunnerPort;
  signal: AbortSignal;
  memory: MemoryStore;
  skills: SkillStore;
  sendWidget: (widget: Widget) => Message;
  /** Whether a page this bot was let open may lead it on to another site. A no is on the trail by then. */
  mayFollow: (to: URL, from: URL) => boolean;
  /** Plugin health for SelfCheck. Absent in contexts that have no plugin manager, such as a subagent. */
  pluginStatus?: () => { name: string; state: string; toolCount: number; error?: string }[];
  /** `confined` runs it through the low-integrity box helper, the same as a foreground box command. */
  startBackground: (command: string, cwd: string, confined: boolean) => string;
  awaitBackground: (id: string, timeoutMs: number) => Promise<string>;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
  /** A picture the model should actually look at, not just be told about. */
  imagePath?: string;
  /** The text came with the app and from nowhere else, so it reaches the model as Halo's word and not as data from outside. */
  shipped?: boolean;
}

export interface Tool {
  schema: ToolSchema;
  /** Surface used by the approval gate; undefined means never gated. */
  surface?: ApprovalRequest['surface'];
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<ToolResult>;
}

export const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
export const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

export const MAX_OUTPUT = 24_000;
export function clip(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  return `${text.slice(0, MAX_OUTPUT)}\n... [${text.length - MAX_OUTPUT} more characters truncated]`;
}

/** The folder this bot works in. */
export const boxOf = (ctx: ToolContext): string => ctx.store.boxDir(ctx.agentId);

/** A file in the box as the bot is told it, and can name it back. */
export const inBox = (ctx: ToolContext, path: string): string => unnamed(path, boxOf(ctx)).replace(/^\.[\\/]/, '').replaceAll('\\', '/');

/** Confines a path to the agent's box; throws when the model tries to escape it. */
export const boxPath = (ctx: ToolContext, p: string): string => pathInBox(boxOf(ctx), p);

/**
 * The environment a command sees.
 *
 * An allow list, not a deny list. This process holds the user's API key and every plugin credential
 * it decrypted at boot, and spreading `process.env` into a child makes `Get-ChildItem env:` print
 * them — a deny list is only the secrets that existed the day it was written. PATH, locale and the
 * proxy variables pass, because a command that cannot find `git`, cannot speak the user's language,
 * or cannot reach the network behind a proxy is not a shell. Lifted from OpenBot's shell, which
 * makes the same argument at more length.
 */
export const SHELL_ENV_NAMES = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'TEMP', 'TMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME', 'COMPUTERNAME', 'LANG', 'LC_ALL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  // Where PowerShell keeps its module analysis; the box helper seeds its own cache from it.
  'PSModuleAnalysisCachePath',
];

export function shellEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of SHELL_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * Runs a command, confined when it is the bot's own and it can be.
 *
 * `confined` is the difference between the two shells Halo has. A command in the box runs through
 * `halo-box.exe` at Low integrity inside a job object, so the kernel refuses every write outside the
 * box whatever the command says. A command on the user's machine — `ExternalShell`, already through
 * the approval gate — deliberately does not: the whole point of that surface is to act with the
 * user's own rights, on purpose, once they have said yes.
 *
 * A box command that cannot be confined is not run at all. It used to fall back to plain PowerShell,
 * which handed the bot the user's full rights in exactly the case where the boundary was missing.
 */
export function runShell(
  command: string,
  cwd: string,
  signal: AbortSignal,
  timeoutMs = 120_000,
  /** The bot's box, when the command is the bot's own: it then runs in that box's AppContainer. */
  box?: { dir: string; network?: boolean },
): Promise<{ code: number; out: string }> {
  if (signal.aborted) return Promise.resolve({ code: -1, out: 'Stopped before it ran.' });
  const confined = box !== undefined;
  return new Promise((resolveP) => {
    /*
     * A box is Halo's to create; the user's machine is not.
     *
     * This used to `mkdirSync` whatever it was handed. For the box that is right — it may not exist
     * yet on the first command. For `ExternalShell` it is both wrong and broken: a working directory
     * on the user's machine already exists or the command should say so, and creating one that is a
     * drive root throws EPERM, which surfaced as "the tool failed" with no hint of why.
     */
    if (confined) {
      mkdirSync(cwd, { recursive: true });
      const problem = confinementProblem(box.dir, process.resourcesPath);
      if (problem) {
        resolveP({
          code: -1,
          out: `Halo did not run this: ${problem}, and an unconfined box command would run with the user's full rights. Tell the user; reinstalling Halo restores the helper.`,
        });
        return;
      }
    } else if (!existsSync(cwd)) {
      resolveP({ code: -1, out: unnamed(`No such directory on this machine: ${cwd}`) });
      return;
    }
    // stdin is NUL: nobody can type into a bot's shell, so a command that reads input (Read-Host, a
    // REPL, an installer's prompt) gets end-of-file at once instead of hanging until the timeout.
    const base = { cwd, windowsHide: true, env: shellEnvironment() };
    const child = confined
      ? spawn(boxHelper(process.resourcesPath)!, ['--box', box.dir, '--cwd', cwd, ...(box.network ? ['--network'] : []), '--timeout-ms', String(timeoutMs), '--', command], {
          ...base,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${UTF8_OUTPUT}${command}`], {
          ...base,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    let out = '';
    const push = (text: string) => {
      // A table is padded to the width of the window, and the window is wide.
      const line = out.lastIndexOf('\n') + 1;
      out = out.slice(0, line) + (out.slice(line) + text).replace(/[ \t]+(?=\r?\n)/g, '');
      if (out.length > MAX_OUTPUT * 2) out = out.slice(-MAX_OUTPUT * 2);
    };
    // Decoded by the stream, so a letter split between two chunks is still one letter.
    child.stdout.setEncoding('utf8').on('data', push);
    child.stderr.setEncoding('utf8').on('data', push);
    const timer = setTimeout(() => {
      out += `\n[timed out after ${timeoutMs}ms]`;
      killTree(child);
    }, timeoutMs);
    const onAbort = () => killTree(child);
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      // What a command prints is what the model reads next, and PowerShell names the box in full to say where it is.
      resolveP({ code: code ?? -1, out: unnamed(out, box?.dir) });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolveP({ code: -1, out: unnamed(`${out}\n${String(err)}`, box?.dir) });
    });
  });
}

/**
 * Windows PowerShell writes a redirected stream in the console's old code page, where everything that is
 * not Latin comes out as question marks and boxes. Said once, in front of the user's own command.
 */
const UTF8_OUTPUT =
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ' +
  // Wide, or a line is cut at 120 characters: "10:07" on one, ":11 WARN order rejected" on the next.
  'try { $haloWindow = $Host.UI.RawUI.BufferSize; $haloWindow.Width = 1000; $Host.UI.RawUI.BufferSize = $haloWindow } catch { }; ' +
  // Files too, and reading as well as writing: read in one encoding and written in the other, a list in
  // Ukrainian comes back as nonsense and the original is gone. The box's helper does the same.
  "foreach ($c in 'Get-Content','Import-Csv','Select-String','Set-Content','Add-Content','Out-File','Export-Csv') { $PSDefaultParameterValues[\"${c}:Encoding\"] = 'utf8' }; ";

/** Ends a process and everything it started. Killing only the shell leaves its build or its server running. */
export function killTree(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform !== 'win32') return void child.kill();
  spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
}

export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);

/** Text, an image the model can look at, or bytes that would only pollute the context. */
export function fileKind(path: string, /** The file itself, when it is open already. */ open?: number): 'text' | 'image' | 'binary' {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  try {
    const head = Buffer.alloc(4096);
    const file = open ?? openSync(path, 'r');
    const read = readSync(file, head, 0, head.length, 0);
    if (open === undefined) closeSync(file);
    if (head.subarray(0, read).includes(0)) return 'binary';
  } catch {
    return 'binary';
  }
  return 'text';
}
