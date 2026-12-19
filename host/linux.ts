import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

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

function wslc(): string | null {
  const path = join(process.env.ProgramW6432 ?? process.env.ProgramFiles ?? 'C:\\Program Files', 'WSL', 'wslc.exe');
  return process.platform === 'win32' && existsSync(path) ? path : null;
}

/** Named after the recipe it was built from: a changed recipe is another image, and the old one is not taken for it. */
export function linuxImage(recipeDir: string): string {
  const recipe = readFileSync(join(recipeDir, 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n');
  return `${REPOSITORY}:${createHash('sha256').update(recipe).digest('hex').slice(0, 12)}`;
}
let image = '';

const ENV = { ...process.env, WSL_UTF8: '1' };
const ask = (tool: string, args: string[], timeout = 30_000) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(tool, args, { windowsHide: true, timeout, env: ENV, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : -1) : 0, out: `${stdout}${stderr}` })),
  );

/** Looks whether the machine is there. Called at startup and after it has been set up or removed. */
export async function findLinux(recipeDir: string): Promise<LinuxState> {
  const tool = wslc();
  if (!tool) return (state = { ready: false, possible: false, detail: 'needs WSL 2.9.3 or later: wsl --update' });
  image = linuxImage(recipeDir);
  const { code } = await ask(tool, ['image', 'inspect', image]);
  return (state = code === 0 ? { ready: true, possible: true, detail: image } : { ready: false, possible: true, detail: 'not set up yet' });
}

/** Builds the image: some 2.5 GB from Debian, a few minutes. Each line of the build goes to `onLine`. */
export async function buildLinux(recipeDir: string, onLine: (line: string) => void, signal?: AbortSignal): Promise<LinuxState> {
  const tool = wslc();
  if (!tool) return findLinux(recipeDir);
  const name = linuxImage(recipeDir);
  const last: string[] = [];
  const code = await new Promise<number>((resolve) => {
    const child = spawn(tool, ['build', '-t', name, '--progress', 'plain', recipeDir], { windowsHide: true, env: ENV, stdio: ['ignore', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
    const read = (text: string) => {
      for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        last.push(line);
        if (last.length > 20) last.shift();
        onLine(line);
      }
    };
    child.stdout.setEncoding('utf8').on('data', read);
    child.stderr.setEncoding('utf8').on('data', read);
    child.on('close', (c) => resolve(c ?? -1));
    child.on('error', () => resolve(-1));
  });
  const found = await findLinux(recipeDir);
  if (found.ready) await removeLinux(recipeDir, name);
  return found.ready || code === 0 ? found : (state = { ...found, detail: `the build failed: ${last.slice(-3).join(' ').slice(0, 300)}` });
}

/** Takes the images away that Halo built, all but `keep`. Nothing else in WSL is touched: only names of this repository are. */
export async function removeLinux(recipeDir: string, keep = ''): Promise<LinuxState> {
  const tool = wslc();
  if (tool) {
    const { out } = await ask(tool, ['image', 'ls', '--format', 'json']);
    const names = [...out.matchAll(new RegExp(`${REPOSITORY}:[0-9a-f]{12}(?![0-9a-f])`, 'g'))].map((m) => m[0]);
    const split = [...out.matchAll(new RegExp(`"Repository":"${REPOSITORY}"[^{}]*?"Tag":"([0-9a-f]{12})"`, 'g'))].map((m) => `${REPOSITORY}:${m[1]}`);
    for (const name of new Set([...names, ...split])) if (name !== keep) await ask(tool, ['image', 'rm', name], 120_000);
  }
  return findLinux(recipeDir);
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
    '--pull', 'never',
    '--volume', `${box}:/box`,
    '--workdir', inside ? `/box/${inside}` : '/box',
    from, 'bash', '-c', command,
  ];
}

/** Said by the tool about its own cgroups each time a limit on memory is set; nothing a bot can use. */
const NOISE = /^wsl: Your kernel does not support swap limit capabilities.*\r?\n?/gm;

/** Runs one command in a fresh machine, with the bot's box as /box. */
export function runLinux(command: string, box: string, cwd: string, signal: AbortSignal, timeoutMs: number, most = 60_000): Promise<{ code: number; out: string }> {
  const tool = wslc();
  if (!tool || !state.ready) return Promise.resolve({ code: -1, out: `There is no Linux machine here: ${state.detail}.` });
  if (signal.aborted) return Promise.resolve({ code: -1, out: 'Stopped before it ran.' });
  const name = `halo-${randomUUID()}`;
  return new Promise((resolve) => {
    const child = spawn(tool, linuxArgs(name, box, cwd, command), { windowsHide: true, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const push = (text: string) => {
      out += text;
      if (out.length > most * 2) out = out.slice(-most * 2);
    };
    child.stdout.setEncoding('utf8').on('data', push);
    child.stderr.setEncoding('utf8').on('data', push);
    // The machine, not the program that started it: ending that one alone would leave the command running.
    const end = () => void execFile(tool, ['kill', name], { windowsHide: true, env: ENV }, () => child.kill());
    const timer = setTimeout(() => {
      out += `\n[timed out after ${timeoutMs}ms]`;
      end();
    }, timeoutMs);
    signal.addEventListener('abort', end, { once: true });
    const done = (code: number) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve({ code, out: out.replace(NOISE, '') });
    };
    child.on('close', (code) => done(code ?? -1));
    child.on('error', (error) => {
      out += String(error);
      done(-1);
    });
  });
}

/** One line for the prompt, when there is a machine to speak of. */
export const linuxLine = () =>
  state.ready
    ? 'Linux is a second shell: bash on a machine with Python 3 (pandas, openpyxl, python-docx, python-pptx, pypdf, matplotlib), LibreOffice, pandoc, OCR, ffmpeg and Chromium. Your box is /box there. Use it for documents, PDF, pictures and anything in Python.'
    : '';
