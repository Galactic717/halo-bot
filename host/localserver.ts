import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface Launcher {
  path: string;
  /** file name without extension and without a leading "Start " */
  name: string;
  alias?: string;
  modelFile?: string;
  host: string;
  port: number;
  contextWindow?: number;
  slots: number;
  /** MiB the script itself insists on, when it checks */
  minVramMiB?: number;
  minRamMiB?: number;
  vision: boolean;
}

export type ServerState =
  | { state: 'stopped' }
  | { state: 'starting'; launcher: Launcher; sinceMs: number; lastLine: string }
  | { state: 'ready'; launcher: Launcher; /** false when it was already running and Halo only connected to it */ owned: boolean; baseUrl: string }
  | { state: 'error'; launcher: Launcher; message: string };

const MAX_LAUNCHER_BYTES = 64 * 1024;
const MAX_OUTPUT_LINES = 200;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
const FLAG_ALIASES: Record<string, string> = { '-m': '--model', '-a': '--alias', '-c': '--ctx-size', '-np': '--parallel' };
const VALUE_FLAGS = new Set(['--port', '--host', '--model', '--alias', '--ctx-size', '--parallel', '--kv-unified-per-slot', '--mmproj']);

const positiveInt = (s?: string) => (s && /^\d+$/.test(s) && Number.isSafeInteger(+s) && +s > 0 ? +s : undefined);

function parseServerFlags(args: string[]) {
  // It answers with numbers about a text, not with words: nothing a bot could talk to.
  if (args.some((arg) => /^--(embeddings?|rerank(ing)?)$/.test(arg))) return null;
  const vals = new Map<string, string>();
  let noMmproj = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!tok.startsWith('-')) continue;
    const eq = tok.indexOf('=');
    const rawFlag = eq >= 0 ? tok.slice(0, eq) : tok;
    const flag = FLAG_ALIASES[rawFlag] ?? rawFlag;
    if (flag === '--no-mmproj') noMmproj = true;
    else if (VALUE_FLAGS.has(flag)) {
      const val = eq >= 0 ? tok.slice(eq + 1) : !args[i + 1]?.startsWith('--') ? args[++i] : undefined;
      if (val) vals.set(flag, val);
    }
  }
  const port = positiveInt(vals.get('--port'));
  if (!port || port > 65535) return null;
  const slots = positiveInt(vals.get('--parallel')) ?? 1;
  const ctx = positiveInt(vals.get('--ctx-size'));
  const win = positiveInt(vals.get('--kv-unified-per-slot')) ?? (ctx ? Math.floor(ctx / slots) : undefined);
  return {
    host: vals.get('--host') || '127.0.0.1',
    port,
    slots,
    vision: vals.has('--mmproj') && !noMmproj,
    ...(vals.get('--alias') ? { alias: vals.get('--alias') } : {}),
    ...(vals.get('--model') ? { modelFile: vals.get('--model') } : {}),
    ...(win && win > 0 ? { contextWindow: win } : {}),
  };
}

/** Parses one Windows .bat/.cmd launcher; returns null when it does not start llama-server with --port. */
export function parseLauncher(path: string, text: string): Launcher | null {
  const sep = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  const dp0 = sep >= 0 ? path.slice(0, sep + 1) : '';
  const stem = path.slice(sep + 1).replace(/\.[^.]+$/, '') || path.slice(sep + 1);
  const name = stem.replace(/^start\s+/i, '') || stem;

  const lines: string[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const prev = lines.at(-1);
    // In cmd.exe :: is a label, so a trailing ^ on it does not continue onto the next line.
    if (prev !== undefined && !prev.trimStart().startsWith('::') && /(?<!\^)(?:\^\^)*\^[ \t]*$/.test(prev)) {
      lines[lines.length - 1] = prev.replace(/\^[ \t]*$/, '') + raw;
    } else lines.push(raw);
  }

  const vars = new Map<string, string>();
  const expand = (v: string) =>
    v.replace(/%~dp0/gi, dp0).replace(/([%!])([A-Za-z0-9_.-]+)\1/g, (full, _q, k: string) => vars.get(k.toUpperCase()) ?? full);
  const isServerBin = (tok?: string) => /^llama-server(?:\.exe)?$/i.test((tok ?? '').replace(/^@/, '').split(/[\\/]/).pop() ?? '');

  let minVramMiB: number | undefined;
  let minRamMiB: number | undefined;
  let parsed: ReturnType<typeof parseServerFlags> = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('::') || /^@?rem(?:[\s.]|$)/i.test(line)) continue;

    const [, qk, qv, pk, pv] = line.match(/^@?set\s+(?:"([^"=]+)=([^"]*)"|([A-Za-z_]\w*)=(.*))$/i) ?? [];
    if (qk || pk) {
      vars.set((qk ?? pk)!.toUpperCase(), expand(qk ? qv! : pv!.trim()));
      continue;
    }

    // Read the left-hand variable name before expansion since scripts often clear it with `set "FREE_VRAM="`.
    const [, lhs, rhs] = line.match(/^@?if\s+(?:\/i\s+)?"?[%!]([^%!\s"]+)[%!]"?\s+lss\s+"?([^\s("]+)"?/i) ?? [];
    if (lhs) {
      const mib = positiveInt(expand(rhs!).replace(/^"|"$/g, ''));
      if (mib) {
        if (/vram/i.test(lhs)) minVramMiB = mib;
        else if (/(?:^|[^a-z])ram(?:$|[^a-z])/i.test(lhs)) minRamMiB = mib;
      }
      continue;
    }

    const tokens = Array.from(expand(line).matchAll(/(?:"[^"]*"|[^\s"]+)+/g), (m) => m[0].replace(/"/g, ''));
    const argStart = isServerBin(tokens[0]) ? 1 : /^@?call$/i.test(tokens[0] ?? '') && isServerBin(tokens[1]) ? 2 : -1;
    if (argStart >= 0) parsed = parseServerFlags(tokens.slice(argStart)) ?? parsed;
  }

  return parsed
    ? { path, name, ...parsed, ...(minVramMiB !== undefined ? { minVramMiB } : {}), ...(minRamMiB !== undefined ? { minRamMiB } : {}) }
    : null;
}

/** Scans *.bat and *.cmd in dir (non-recursive), skipping unreadable or oversized (> 64 KB) files. */
export function scanLaunchers(dir: string): Launcher[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: Launcher[] = [];
  for (const name of names) {
    if (!/\.(?:bat|cmd)$/i.test(name)) continue;
    const fullPath = join(dir, name);
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile() || stat.size > MAX_LAUNCHER_BYTES) continue;
      const launcher = parseLauncher(fullPath, readFileSync(fullPath, 'utf8'));
      if (launcher) out.push(launcher);
    } catch {
      /* skip unreadable files */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

/** Free VRAM on the first NVIDIA GPU in MiB, or null when nvidia-smi is absent, fails, or hangs. */
export async function freeVramMiB(): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--id=0', '--query-gpu=memory.free', '--format=csv,noheader,nounits'],
      { timeout: 3_000, windowsHide: true },
    );
    const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first && /^\d+$/.test(first) ? Number.parseInt(first, 10) : null;
  } catch {
    return null;
  }
}

/** Wildcard bind addresses cannot be dialed on Windows, so connect on loopback instead. */
function connectHost(host: string): string {
  const h = host.trim();
  if (!h || h === '0.0.0.0') return '127.0.0.1';
  return h === '::' || h === '[::]' ? '[::1]' : h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

async function checkHealth(url: string, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(50, timeoutMs))]) });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    const data = (await res.json()) as { status?: unknown };
    return typeof data === 'object' && data !== null && data.status === 'ok';
  } catch {
    return false;
  }
}

/** The names a server answers to; empty when it will not say. */
async function servedModels(baseUrl: string, signal: AbortSignal): Promise<string[]> {
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS)]) });
    const { data } = (await res.json()) as { data?: { id?: unknown }[] };
    return (data ?? []).flatMap((m) => (typeof m.id === 'string' ? [m.id] : []));
  } catch {
    return [];
  }
}

async function killTree(child: ChildProcess, exited: Promise<void>): Promise<void> {
  // Guard on exitCode so we never kill a PID that already exited and could be reused.
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 10_000, windowsHide: true }).catch(() => {});
    } else child.kill('SIGTERM');
  }
  await Promise.race([exited, wait(5_000, undefined, { ref: false })]);
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Decodes stream chunks into non-empty lines without throwing on OEM bytes; returns a flush callback. */
function watchLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): () => void {
  if (!stream) return () => {};
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let partial = '';
  const push = (text: string) => {
    const combined = partial + text;
    // Hold a lone trailing \r so a \r\n split across chunks stays one line break.
    const holdCr = combined.endsWith('\r');
    const parts = (holdCr ? combined.slice(0, -1) : combined).split(/\r\n|\n|\r/);
    partial = (parts.pop() ?? '') + (holdCr ? '\r' : '');
    for (const p of parts) if (p.trim()) onLine(p.trim());
  };
  stream.on('data', (chunk: Buffer) => push(decoder.decode(chunk, { stream: true })));
  return () => {
    push(decoder.decode());
    if (partial.trim()) onLine(partial.trim());
    partial = '';
  };
}

export class LocalServer {
  private onChange: (state: ServerState) => void;
  private startTimeoutMs: number;
  private pollMs: number;
  private current: ServerState = { state: 'stopped' };
  private active: { child: ChildProcess; exited: Promise<void>; markStopping: () => void } | null = null;
  private startAbort: AbortController | null = null;
  private starting: { path: string; promise: Promise<ServerState> } | null = null;
  private stopInFlight: Promise<void> | null = null;
  private generation = 0;

  constructor(opts: { onChange: (state: ServerState) => void; startTimeoutMs?: number; pollMs?: number }) {
    this.onChange = opts.onChange;
    this.startTimeoutMs = opts.startTimeoutMs ?? 180_000;
    this.pollMs = opts.pollMs ?? 500;
  }

  state(): ServerState {
    return this.current;
  }

  // Not async: a second start() for the same launcher while starting must return the exact same Promise.
  start(launcher: Launcher): Promise<ServerState> {
    if (this.starting?.path === launcher.path) return this.starting.promise;
    const generation = ++this.generation;
    const promise = this.runStart(launcher, generation).then((result) => {
      if (this.generation === generation) this.starting = null;
      return result;
    });
    this.starting = { path: launcher.path, promise };
    return promise;
  }

  async stop(): Promise<void> {
    const stopGen = ++this.generation;
    this.starting = null;
    this.startAbort?.abort();
    await this.stopOwnedProcess();
    if (this.generation === stopGen && this.current.state !== 'stopped') this.setState({ state: 'stopped' });
  }

  private setState<T extends ServerState>(next: T): T {
    this.current = next;
    this.onChange(next);
    return next;
  }

  private async stopOwnedProcess(): Promise<void> {
    if (this.stopInFlight) await this.stopInFlight;
    const proc = this.active;
    if (!proc) return;
    this.active = null;
    proc.markStopping();
    const killing = killTree(proc.child, proc.exited).finally(() => {
      if (this.stopInFlight === killing) this.stopInFlight = null;
    });
    this.stopInFlight = killing;
    await killing;
  }

  private async awaitCancelled(): Promise<ServerState> {
    if (this.stopInFlight) await this.stopInFlight;
    return this.current.state === 'stopped' ? this.current : { state: 'stopped' };
  }

  private async runStart(launcher: Launcher, generation: number): Promise<ServerState> {
    this.startAbort?.abort();
    const startAbort = new AbortController();
    this.startAbort = startAbort;
    const { signal } = startAbort;
    const cancelled = () => this.generation !== generation;

    const origin = `http://${connectHost(launcher.host)}:${launcher.port}`;
    const healthUrl = `${origin}/health`;
    const baseUrl = `${origin}/v1`;

    const cur = this.current;
    if (cur.state === 'ready' && cur.owned && cur.launcher.path === launcher.path && cur.baseUrl === baseUrl && this.active?.child.exitCode === null) {
      if (await checkHealth(healthUrl, signal, HEALTH_PROBE_TIMEOUT_MS)) return cancelled() ? this.awaitCancelled() : this.current;
      if (cancelled()) return this.awaitCancelled();
    }

    // Stop any previously owned process before probing /health so a stale server on the same port is not reused.
    if (this.active || this.stopInFlight) {
      await this.stopOwnedProcess();
      if (cancelled()) return this.awaitCancelled();
      if (this.current.state !== 'stopped') this.setState({ state: 'stopped' });
    }

    const deadline = Date.now() + this.startTimeoutMs;
    const probeMs = () => Math.min(HEALTH_PROBE_TIMEOUT_MS, Math.max(50, deadline - Date.now()));
    if (await checkHealth(healthUrl, signal, probeMs())) {
      // Somebody else's server answers here. Good, if it is the model that was asked for.
      const serving = launcher.alias ? await servedModels(baseUrl, signal) : [];
      if (cancelled()) return this.awaitCancelled();
      if (serving.length && !serving.includes(launcher.alias!)) {
        return this.setState({ state: 'error', launcher, message: `Port ${launcher.port} is taken by a server running ${serving[0]}. Close it first.` });
      }
      return this.setState({ state: 'ready', launcher, owned: false, baseUrl });
    }
    if (cancelled()) return this.awaitCancelled();

    const sinceMs = Date.now();
    this.setState({ state: 'starting', launcher, sinceMs, lastLine: '' });

    const outputLines: string[] = [];
    const tail = () => outputLines.slice(-3).join('\n');
    const pushLine = (line: string) => {
      outputLines.push(line);
      if (outputLines.length > MAX_OUTPUT_LINES) outputLines.splice(0, outputLines.length - MAX_OUTPUT_LINES);
      if (!cancelled() && this.current.state === 'starting') {
        this.setState({ state: 'starting', launcher, sinceMs, lastLine: line });
      }
    };

    const safePath = resolve(launcher.path).replace(/"/g, '');
    // With /s and windowsVerbatimArguments, cmd strips only the outer quotes, keeping inner quotes around spaces and &.
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${safePath}" --no-pause"`], {
      cwd: dirname(safePath),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });

    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => { resolveExited = r; });
    const flushes = [watchLines(child.stdout, pushLine), watchLines(child.stderr, pushLine)];
    let deliberatelyStopped = false;
    let processEnded = false;
    const proc = { child, exited, markStopping: () => (deliberatelyStopped = true) };
    this.active = proc;

    const finishChild = (fallback: string) => {
      resolveExited();
      if (processEnded) return;
      processEnded = true;
      for (const flush of flushes) flush();
      if (this.active === proc) this.active = null;
      if (deliberatelyStopped) return;
      this.setState({ state: 'error', launcher, message: tail() || fallback });
      startAbort.abort();
    };
    child.on('error', (err) => finishChild(err.message));
    child.on('close', (code) => finishChild(`server exited with code ${code ?? 'unknown'}`));

    while (!signal.aborted && Date.now() < deadline) {
      await wait(Math.min(this.pollMs, deadline - Date.now()), undefined, { signal }).catch(() => {});
      if (signal.aborted) break;
      if ((await checkHealth(healthUrl, signal, probeMs())) && !signal.aborted) {
        return this.setState({ state: 'ready', launcher, owned: true, baseUrl });
      }
    }

    if (cancelled()) return this.awaitCancelled();
    if (processEnded) return this.current;
    await this.stopOwnedProcess();
    if (cancelled()) return this.awaitCancelled();

    const msg = `timed out after ${this.startTimeoutMs}ms waiting for ${healthUrl}`;
    return this.setState({ state: 'error', launcher, message: tail() ? `${msg}\n${tail()}` : msg });
  }
}
