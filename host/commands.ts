// What "Always allow" remembers about a command, and whether a later command is covered by it.
// Pure, so the approval card in the renderer says exactly what the gate will do.

import { isLive, shellParts } from './shelltext.ts';
import { readSite } from './sites.ts';

/**
 * Programs whose first argument says nothing about what they will do. Remembering `python` or
 * `node build.mjs` as a prefix would be permission to run any script, so these are remembered whole.
 */
const RUNS_ANYTHING = new Set([
  'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'cmd', 'cmd.exe', 'python', 'python3', 'python.exe', 'py', 'node', 'node.exe',
  'deno', 'bun', 'bunx', 'npx', 'npx.cmd', 'uvx', 'pipx', 'bash', 'sh', 'wsl', 'wsl.exe', 'perl', 'ruby', 'php', 'ssh', 'wscript',
  'cscript', 'mshta', 'rundll32', 'regsvr32', 'iex', 'invoke-expression', 'invoke-command', 'icm', 'start-process', 'start', 'saps',
  '&', '.', 'sudo', 'runas', 'curl', 'curl.exe', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod',
]);

export interface CommandScope {
  /** Lower-cased, single-spaced. */
  text: string;
  /** Set when only this very command is covered, not everything that starts like it. */
  exact: boolean;
}

function squeeze(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * How much of a command a remembered "Always allow" covers.
 *
 * The program and its subcommand — `git push`, so approving a push does not also approve
 * `git config --global`. When there is no subcommand to name, or the program runs whatever it is
 * handed, the scope is the whole command: a rule that fires once is a nuisance, and a rule for `node`
 * is standing permission to run anything.
 */
export function commandScope(command: string): CommandScope {
  const words = command.trim().split(/\s+/).filter(Boolean);
  const head = (words[0] ?? '').toLowerCase();
  const second = words[1] ?? '';
  const isSubcommand = /^[a-z][\w-]*$/i.test(second);
  if (head && isSubcommand && !RUNS_ANYTHING.has(head) && !/[\\/:"'`$(]/.test(head)) {
    return { text: `${head} ${second.toLowerCase()}`, exact: false };
  }
  return { text: squeeze(command), exact: true };
}

/** Quoted text that PowerShell takes literally, blanked so a `;` in a commit message is not a second command. */
function withoutLiterals(command: string): string {
  return shellParts(command)
    .map((part) => (part.kind === 'code' || (part.kind === 'string' && isLive(part.text)) ? part.text : part.kind === 'comment' ? ' ' : "''"))
    .join('');
}

/**
 * Whether a command is more than one program with plain arguments: a chain, a pipe, a redirect, a
 * substitution, a variable. `git status; anything` starts with `git status`, which is how one approval
 * used to become permission for the rest of the line.
 */
export function doesMoreThanOneThing(command: string): boolean {
  return /[;&|`<>{}$()\r\n]/.test(withoutLiterals(command.trim()));
}

/** Whether a remembered permission covers this command. */
export function scopeAllows(command: string, scope: CommandScope): boolean {
  const text = squeeze(command);
  const covered = squeeze(scope.text);
  if (text === covered) return true;
  // A rule written before commands were remembered whole can still say just `node`.
  if (RUNS_ANYTHING.has(covered)) return false;
  return !scope.exact && text.startsWith(`${covered} `) && !doesMoreThanOneThing(command);
}

/** Whether a remembered refusal catches this command, wherever in the line it sits. */
export function scopeForbids(command: string, scope: CommandScope): boolean {
  const covered = squeeze(scope.text);
  if (squeeze(command) === covered) return true;
  if (scope.exact) return false;
  return command.split(/[;&|\r\n(){}]+/).some((part) => {
    const text = squeeze(part);
    return text === covered || text.startsWith(`${covered} `);
  });
}

/** What answering "Always" to one approval would write down. */
export type ApprovalScope =
  | { kind: 'command'; text: string; exact: boolean }
  | { kind: 'folder'; path: string }
  | { kind: 'host'; host: string }
  /** A site, for the one bot that asked. */
  | { kind: 'site'; site: string }
  | { kind: 'tool'; tool: string }
  /** Nothing is remembered: this is asked every time. */
  | { kind: 'none' };

/**
 * The narrowest thing that is still useful a second time: a command and its subcommand, the folder a
 * file is in, or one tool of one plugin. A press that sends, buys or deletes is never remembered —
 * "Send" on one page says nothing about "Send" on the next.
 */
export function approvalScope(request: { command?: string; path?: string; url?: string; tool?: string; intent?: string; newSite?: boolean }): ApprovalScope {
  if (request.intent === 'commit' || request.intent === 'upload') return { kind: 'none' };
  if (request.command) return { kind: 'command', ...commandScope(request.command) };
  if (request.path) {
    const folder = request.path.replace(/[\\/]+[^\\/]*$/, '');
    // The root of a drive is not a folder anybody meant to grant from a card about one file.
    return /[\\/][^\\/]/.test(folder) ? { kind: 'folder', path: folder } : { kind: 'none' };
  }
  if (request.url) {
    // A machine on the user's own network, or a site they let the bot hand their things to.
    const host = (request.intent === 'reach_private' || request.intent === 'send_out') && URL.canParse(request.url) ? new URL(request.url).host : '';
    if (host) return { kind: 'host', host };
    const site = request.newSite ? readSite(request.url) : undefined;
    return site ? { kind: 'site', site } : { kind: 'none' };
  }
  return request.tool ? { kind: 'tool', tool: request.tool } : { kind: 'none' };
}
