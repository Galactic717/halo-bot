import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { unnamed } from './folders.ts';

/**
 * A bot's Linux machine: a container of WSL's own (`wslc.exe`, WSL 2.9.3 and later), for what a box cannot do,
 * which is Python, documents, OCR and a browser without a window.
 *
 * Every command gets a fresh machine from one image and the machine is gone when the command ends, so
 * nothing a bot does to it lasts and there is nothing to restore. The one thing that lasts is the bot's box, which
 * is there as /box and is all of this computer that the machine can see. It has no network, whatever the bot's box
 * has: a container with one can reach what listens on this computer, which the box's AppContainer cannot.
 *
 * The box stays the first boundary and this is beside it, not instead of it: Windows programs and the
 * bot's files are still the box's shell's.
 */

const REPOSITORY = 'halo-linux';
const MEMORY = '4g';
const CPUS = '4';
/** Room for what a command puts aside. It is memory, so it is part of MEMORY and gone with the machine. */
const SCRATCH = '1g';
/** The first with the fix for CVE-2026-112917, about containers and the computer they run on. */
const OLDEST = [3, 0, 3];

export interface LinuxState {
  /** Commands can run. */
  ready: boolean;
  /** WSL's container tool is on this computer. */
  possible: boolean;
  detail: string;
}

let state: LinuxState = { ready: false, possible: false, detail: 'not looked for yet' };
export const linuxReady = () => state.ready;
export const linuxState = () => state;
/** For tests, which have no machine or must not depend on one. */
export const setLinuxState = (next: LinuxState) => void (state = next);

/** The program, and what goes before its arguments. Tests put one of their own here. */
let instead: string[] | null = null;
export const useForTests = (command: string[] | null) => void (instead = command);
function wslc(): string[] | null {
  if (instead) return instead;
  const path = join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? 'C:\\Program Files', 'WSL', 'wslc.exe');
  return process.platform === 'win32' && existsSync(path) ? [path] : null;
}

/** Named after the recipe it was built from: a changed recipe is another image, and the old one is not taken for it. */
export function linuxImage(recipeDir: string): string {
  const recipe = readFileSync(join(recipeDir, 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n');
  return `${REPOSITORY}:${createHash('sha256').update(recipe).digest('hex').slice(0, 12)}`;
}
let image = '';

/** What WSL's tool needs to find itself and the user's images. Not the rest of Halo's environment: that may hold keys. */
const environment = () => {
  const names = ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'ProgramData', 'ProgramFiles', 'ProgramW6432', 'NUMBER_OF_PROCESSORS'];
  return { ...Object.fromEntries(names.flatMap((n) => (process.env[n] === undefined ? [] : [[n, process.env[n]]]))), WSL_UTF8: '1' } as NodeJS.ProcessEnv;
};
const ask = (tool: string[], args: string[], timeout = 30_000) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(tool[0]!, [...tool.slice(1), ...args], { windowsHide: true, timeout, env: environment(), encoding: 'utf8' }, (error, stdout, stderr) =>
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, out: `${stdout}${stderr}` }),
    ),
  );

/** Looks whether the machine is there. Called at startup and after it has been set up or removed. */
export async function findLinux(recipeDir: string): Promise<LinuxState> {
  const tool = wslc();
  const missing = `needs WSL ${OLDEST.join('.')} or later: wsl --update`;
  if (!tool) return (state = { ready: false, possible: false, detail: missing });
  try {
    image = linuxImage(recipeDir);
  } catch {
    return (state = { ready: false, possible: false, detail: 'its recipe is missing from this install' });
  }
  const version = /(\d+)\.(\d+)\.(\d+)/.exec((await ask(tool, ['--version'])).out)?.slice(1).map(Number);
  const at = version ? OLDEST.findIndex((n, i) => version[i] !== n) : -1;
  if (!version || (at >= 0 && version[at]! < OLDEST[at]!)) return (state = { ready: false, possible: false, detail: missing });
  const names = await images(tool);
  if (!names) return (state = { ready: false, possible: true, detail: 'WSL does not answer' });
  return (state = names.includes(image) ? { ready: true, possible: true, detail: image } : { ready: false, possible: true, detail: 'not set up yet' });
}

/** The images Halo built, by their whole names, or null when WSL would not say. */
async function images(tool: string[]): Promise<string[] | null> {
  const { code, out } = await ask(tool, ['image', 'ls', '--format', 'json']);
  if (code !== 0) return null;
  return out.split(/\r?\n/).flatMap((line) => {
    try {
      const { Repository, Tag } = JSON.parse(line) as { Repository?: string; Tag?: string };
      return Repository?.replace(/^docker\.io\/library\//, '') === REPOSITORY && /^[0-9a-f]{12}$/.test(Tag ?? '') ? [`${REPOSITORY}:${Tag}`] : [];
    } catch {
      return [];
    }
  });
}

/** Builds the image: some 2.5 GB from Debian, a few minutes. Each line of the build goes to `onLine`. */
export async function buildLinux(recipeDir: string, onLine: (line: string) => void, signal?: AbortSignal): Promise<LinuxState> {
  const tool = wslc();
  const before = await findLinux(recipeDir);
  if (!tool || !before.possible) return before;
  const last: string[] = [];
  const code = await new Promise<number>((resolve) => {
    const child = spawn(tool[0]!, [...tool.slice(1), 'build', '-t', image, '--progress', 'plain', recipeDir], { windowsHide: true, env: environment(), stdio: ['ignore', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
    const lines = () => {
      let rest = '';
      return (text: string) => {
        const parts = (rest + text).split(/\r?\n/);
        // The end of a piece is seldom the end of a line.
        rest = parts.pop() ?? '';
        for (const line of parts.map((l) => l.trim()).filter(Boolean)) {
          last.push(line);
          if (last.length > 20) last.shift();
          onLine(line);
        }
      };
    };
    child.stdout.setEncoding('utf8').on('data', lines());
    child.stderr.setEncoding('utf8').on('data', lines());
    child.on('close', (c) => resolve(c ?? -1));
    child.on('error', () => resolve(-1));
  });
  const found = await findLinux(recipeDir);
  if (code !== 0 || !found.ready) return (state = { ...found, detail: unnamed(`the build failed: ${last.slice(-3).join(' ').slice(0, 300)}`) });
  return removeLinux(recipeDir, image);
}

/** Takes the images away that Halo built, all but `keep`. Nothing else in WSL is touched. */
export async function removeLinux(recipeDir: string, keep = ''): Promise<LinuxState> {
  const tool = wslc();
  let left = '';
  for (const name of (tool && (await images(tool))) ?? []) {
    if (name === keep) continue;
    const { code, out } = await ask(tool!, ['image', 'rm', name], 120_000);
    if (code !== 0) left = unnamed(out.trim().slice(0, 200));
  }
  const found = await findLinux(recipeDir);
  return left && !keep ? (state = { ...found, detail: `it could not be removed: ${left}` }) : found;
}

/** What a command is run with. Apart, so that a test can hold every limit in it. */
export function linuxArgs(name: string, box: string, cwd: string, command: string, from = image): string[] {
  const inside = relative(box, cwd).replaceAll('\\', '/');
  return [
    'run', '--rm', '--name', name,
    '--network', 'none',
    '--cap-drop', 'ALL',
    '--user', '1000:1000',
    '--memory', MEMORY,
    '--cpus', CPUS,
    '--ulimit', 'nproc=2048',
    '--tmpfs', `/tmp:size=${SCRATCH}`,
    '--pull', 'never',
    '--volume', `${box}:/box`,
    '--workdir', inside ? `/box/${inside}` : '/box',
    // After `--`, or a command that begins with a dash is taken for an option.
    from, 'bash', '-c', '--', command,
  ];
}

/** Said by the tool about its own cgroups each time a limit on memory is set; nothing a bot can use. */
const NOISE = /^wsl: Your kernel does not support swap limit capabilities.*\r?\n?/gm;

/** The machines that are up now, by name, with the box each has and how to end it. */
const running = new Map<string, { box: string; end: () => void; ended: Promise<unknown> }>();

/** Ends every machine, or those with this box, and waits until they are gone. For a bot that is deleted, and for leaving. */
export async function stopLinux(box?: string): Promise<void> {
  const these = [...running.values()].filter((r) => box === undefined || r.box === box);
  for (const r of these) r.end();
  await Promise.all(these.map((r) => r.ended));
}

const SHORTEST = 1000;
const LONGEST = 10 * 60_000;

/** Runs one command in a fresh machine, with the bot's box as /box. */
export function runLinux(command: string, box: string, cwd: string, signal: AbortSignal, timeoutMs: number, most = 60_000): Promise<{ code: number; out: string }> {
  const tool = wslc();
  if (!tool || !state.ready || !image) return Promise.resolve({ code: -1, out: `There is no Linux machine here: ${state.detail}.` });
  if (signal.aborted) return Promise.resolve({ code: -1, out: 'Stopped before it ran.' });
  const ms = Math.min(LONGEST, Math.max(SHORTEST, Number.isFinite(timeoutMs) ? timeoutMs : SHORTEST));
  const name = `halo-${randomUUID()}`;
  mkdirSync(box, { recursive: true });
  let end = () => {};
  const ended = new Promise<{ code: number; out: string }>((resolve) => {
    const child = spawn(tool[0]!, [...tool.slice(1), ...linuxArgs(name, box, cwd, command)], { windowsHide: true, env: environment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let cut: string | undefined;
    let again: NodeJS.Timeout | undefined;
    const push = (text: string) => {
      out += text;
      if (out.length > most * 2) out = out.slice(-most * 2);
    };
    child.stdout.setEncoding('utf8').on('data', push);
    child.stderr.setEncoding('utf8').on('data', push);
    /*
     * The machine is ended, not the program that started it: that one gone, the command would go on. And asked for
     * until it has happened: in its first moments there is no machine by that name yet, and it would come up after all.
     */
    const stop = (why: string) => {
      if (cut !== undefined) return;
      cut = why;
      const began = Date.now();
      const kill = async () => {
        await ask(tool, ['kill', name], 10_000);
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (Date.now() - began > 30_000) return void child.kill();
        again = setTimeout(() => void kill(), 400);
      };
      void kill();
    };
    end = () => stop('');
    const timer = setTimeout(() => stop(`\n[timed out after ${ms}ms]`), ms);
    signal.addEventListener('abort', end, { once: true });
    const done = (code: number) => {
      clearTimeout(timer);
      clearTimeout(again);
      signal.removeEventListener('abort', end);
      running.delete(name);
      resolve({ code: cut === undefined ? code : -1, out: unnamed(out.replace(NOISE, '') + (cut ?? ''), box) });
    };
    child.on('close', (code) => done(code ?? -1));
    child.on('error', (error) => {
      out += String(error);
      done(-1);
    });
  });
  running.set(name, { box, end: () => end(), ended });
  return ended;
}

/** One line for the prompt, when there is a machine to speak of. */
export const linuxLine = () =>
  state.ready
    ? 'Linux is a second shell: bash on a machine with Python 3 (pandas, openpyxl, python-docx, python-pptx, pypdf, matplotlib), LibreOffice, pandoc, OCR, ffmpeg and Chromium (chromium --headless --no-sandbox). Your box is /box there. Use it for documents, PDF, pictures and anything in Python.'
    : '';
