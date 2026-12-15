import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  freeVramMiB,
  LocalServer,
  parseLauncher,
  scanLaunchers,
  type Launcher,
  type ServerState,
} from './localserver.ts';

const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/launchers', import.meta.url));
const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

function makeTempDir(prefix = 'halo-localserver-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const fn of cleanups.reverse()) {
    await fn().catch(() => {});
  }
  for (const dir of tempDirs.reverse()) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Allocates a free loopback port by binding port 0 briefly and releasing it. */
function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createTcpServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function isPortReachable(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(300) });
    await res.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** Writes a tiny Node HTTP mock server and a .cmd launcher that runs it. */
function writeMockLauncher(
  dir: string,
  opts: {
    scriptName: string;
    port: number;
    host?: string;
    loadingCount?: number;
    id?: string;
    delayListenMs?: number;
    logLine?: string;
    markerFile?: string;
    oemBytes?: boolean;
  },
): Launcher {
  mkdirSync(dir, { recursive: true });
  const serverJs = join(dir, `${opts.scriptName.replace(/[^a-zA-Z0-9_-]/g, '_')}.mjs`);
  const scriptPath = join(dir, opts.scriptName);
  const host = opts.host ?? '127.0.0.1';
  const listenHost = host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';

  const code = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

const port = ${opts.port};
const listenHost = ${JSON.stringify(listenHost)};
const loadingCount = ${opts.loadingCount ?? 0};
const id = ${JSON.stringify(opts.id ?? 'mock')};
const marker = ${JSON.stringify(opts.markerFile ?? '')};
const logLine = ${JSON.stringify(opts.logLine ?? 'server booting')};
const oemBytes = ${opts.oemBytes ? 'true' : 'false'};
const delayListenMs = ${opts.delayListenMs ?? 0};

if (marker) appendFileSync(marker, 'started\\n');
if (oemBytes) {
  process.stdout.write(Buffer.from([0x80, 0x8f, 0xe0, 0xff, 0x0d, 0x0a]));
  process.stderr.write(Buffer.from([0x90, 0xa5, 0xfe, 0x0d, 0x0a]));
}
console.log(logLine);

let healthCalls = 0;
const server = createServer((req, res) => {
  if (req.url === '/health') {
    healthCalls++;
    if (healthCalls <= loadingCount) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Loading model' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.url === '/info') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id, cwd: process.cwd(), args: process.argv.slice(2) }));
    return;
  }
  if (req.url === '/crash') {
    res.writeHead(200).end('crashing');
    console.error('CUDA out of memory while allocating KV cache');
    setTimeout(() => process.exit(1), 20);
    return;
  }
  res.writeHead(404).end();
});

setTimeout(() => {
  server.listen(port, listenHost, () => {
    console.log('listening on ' + listenHost + ':' + port);
  });
}, delayListenMs);
`;
  writeFileSync(serverJs, code, 'utf8');

  const cmd = [
    '@echo off',
    'setlocal',
    `"${process.execPath}" "%~dp0${opts.scriptName.replace(/[^a-zA-Z0-9_-]/g, '_')}.mjs" %*`,
    'if errorlevel 1 goto failed',
    'exit /b 0',
    ':failed',
    'if /i not "%~1"=="--no-pause" pause',
    'exit /b 1',
    '',
  ].join('\r\n');
  writeFileSync(scriptPath, cmd, 'utf8');

  return {
    path: scriptPath,
    name: opts.scriptName.replace(/\.(?:bat|cmd)$/i, '').replace(/^start\s+/i, ''),
    host,
    port: opts.port,
    slots: 1,
    vision: false,
  };
}

test('parseLauncher parses Example 1 (.bat) fixture byte-for-byte with all traps handled', () => {
  const filePath = join(FIXTURES_DIR, 'Start Gemma 4 26B CUDA.bat');
  const parsed = parseLauncher(filePath, readFileSync(filePath, 'utf8'));
  assert.deepEqual(parsed, {
    path: filePath,
    name: 'Gemma 4 26B CUDA',
    alias: 'gemma-4-26B-A4B-it-UD-IQ4_NL',
    modelFile: `${FIXTURES_DIR}\\models\\gemma-4-26B-A4B-it-UD-IQ4_NL.gguf`,
    host: '127.0.0.1',
    port: 9934,
    contextWindow: 114688,
    slots: 1,
    minVramMiB: 14600,
    vision: true,
  });
});

test('parseLauncher parses Example 2 (.cmd) fixture with variable thresholds and --no-mmproj', () => {
  const filePath = join(FIXTURES_DIR, 'Start GPT-OSS 120B F16.cmd');
  const parsed = parseLauncher(filePath, readFileSync(filePath, 'utf8'));
  assert.deepEqual(parsed, {
    path: filePath,
    name: 'GPT-OSS 120B F16',
    alias: 'gpt-oss-120b-f16',
    modelFile: `${FIXTURES_DIR}\\models\\gpt-oss-120b-F16.gguf`,
    host: '127.0.0.1',
    port: 9939,
    contextWindow: 8192,
    slots: 1,
    minVramMiB: 14656,
    minRamMiB: 46080,
    vision: false,
  });
});

test('parseLauncher handles short flags, --port=, comments, --kv-unified-per-slot, and -p trap across fixtures', () => {
  const qwenPath = join(FIXTURES_DIR, 'Qwen 3 30B Multi-Slot.bat');
  assert.deepEqual(parseLauncher(qwenPath, readFileSync(qwenPath, 'utf8')), {
    path: qwenPath,
    name: 'Qwen 3 30B Multi-Slot',
    alias: 'qwen3-30b',
    modelFile: `${FIXTURES_DIR}\\models\\qwen3-30b-a3b-Q4_K_M.gguf`,
    host: '127.0.0.1',
    port: 8088,
    contextWindow: 16384,
    slots: 4,
    minVramMiB: 8192,
    minRamMiB: 16384,
    vision: false,
  });

  const llamaPath = join(FIXTURES_DIR, 'Start Llama 4 Unified KV.cmd');
  assert.deepEqual(parseLauncher(llamaPath, readFileSync(llamaPath, 'utf8')), {
    path: llamaPath,
    name: 'Llama 4 Unified KV',
    alias: 'llama-4-scout',
    modelFile: `${FIXTURES_DIR}\\models\\llama-4-scout.gguf`,
    host: '0.0.0.0',
    port: 9941,
    contextWindow: 32768,
    slots: 4,
    vision: false,
  });

  const miniPath = join(FIXTURES_DIR, 'Start Mini Vision.bat');
  assert.deepEqual(parseLauncher(miniPath, readFileSync(miniPath, 'utf8')), {
    path: miniPath,
    name: 'Mini Vision',
    alias: 'gemma-e4b',
    modelFile: `${FIXTURES_DIR}\\models\\gemma-e4b.gguf`,
    host: '127.0.0.1',
    port: 9945,
    slots: 1,
    vision: true,
  });
});

test('parseLauncher returns null for non-llama scripts, missing --port, -p only, and commented launches', () => {
  assert.equal(parseLauncher('C:\\llm\\Start Idle.bat', '@echo off\necho hello\n'), null);
  assert.equal(parseLauncher('C:\\llm\\Start NoPort.bat', 'llama-server.exe -m model.gguf -c 4096\n'), null);
  // -p is prompt in llama.cpp, never port.
  assert.equal(parseLauncher('C:\\llm\\Start PromptFlag.bat', 'llama-server.exe -m model.gguf -p 9934\n'), null);
  // --cors-origins carries a port in its URL and must not count as --port.
  assert.equal(
    parseLauncher('C:\\llm\\Start CorsOnly.bat', 'llama-server.exe --cors-origins http://127.0.0.1:9934\n'),
    null,
  );
  assert.equal(
    parseLauncher(
      'C:\\llm\\Start Commented.cmd',
      'rem llama-server.exe --port 9934\n:: llama-server.exe --port 9935\necho llama-server.exe --port 9936\n',
    ),
    null,
  );
});

test('parseLauncher preserves spaces and & in %~dp0, keeps Starter intact, and ignores non-RAM checks', () => {
  const path = 'C:\\My Models & Stuff\\Starter.bat';
  const script = [
    '@echo off',
    'set "MODEL=%~dp0sub dir\\model.gguf"',
    'if %PARAM% LSS 5 goto done',
    'echo Need 99999 MiB of VRAM and 88888 MiB of RAM',
    'llama-server.exe --model "%MODEL%" --port 8123',
  ].join('\r\n');
  const parsed = parseLauncher(path, script);
  assert.deepEqual(parsed, {
    path,
    name: 'Starter',
    modelFile: 'C:\\My Models & Stuff\\sub dir\\model.gguf',
    host: '127.0.0.1',
    port: 8123,
    slots: 1,
    vision: false,
  });
});

test('scanLaunchers returns all fixture launchers sorted by name', () => {
  const found = scanLaunchers(FIXTURES_DIR);
  assert.deepEqual(
    found.map((l) => l.name),
    ['Gemma 4 26B CUDA', 'GPT-OSS 120B F16', 'Llama 4 Unified KV', 'Mini Vision', 'Qwen 3 30B Multi-Slot'],
  );
});

test('scanLaunchers skips non-batch files, subfolders, files over 64 KB, and unreadable entries', () => {
  const dir = makeTempDir('halo-scan-');
  const validBody = '@echo off\r\nllama-server.exe --port 9001\r\n';
  writeFileSync(join(dir, 'Start Zeta.cmd'), '@echo off\r\nllama-server.exe --port 9002\r\n');
  writeFileSync(join(dir, 'Alpha.BAT'), validBody);
  writeFileSync(join(dir, 'ignored.txt'), validBody);
  writeFileSync(join(dir, 'no-port.bat'), '@echo off\r\nllama-server.exe -m a.gguf\r\n');

  // Exactly 64 KB is accepted; 64 KB + 1 byte is skipped.
  const exactPrefix = '@echo off\r\nllama-server.exe --port 9003\r\n:: ';
  writeFileSync(join(dir, 'Exact64K.bat'), exactPrefix + 'x'.repeat(64 * 1024 - exactPrefix.length));
  writeFileSync(join(dir, 'Over64K.bat'), exactPrefix + 'x'.repeat(64 * 1024 - exactPrefix.length + 1));

  // Subfolder launchers and directories masquerading as .bat must be ignored.
  mkdirSync(join(dir, 'nested'));
  writeFileSync(join(dir, 'nested', 'Start Nested.bat'), validBody);
  mkdirSync(join(dir, 'Folder.bat'));

  // An unreadable file must be skipped rather than aborting the scan.
  const locked = join(dir, 'Locked.bat');
  writeFileSync(locked, '@echo off\r\nllama-server.exe --port 9004\r\n');
  let lockedWithAcl = false;
  if (process.platform === 'win32') {
    try {
      execFileSync('icacls', [locked, '/deny', '*S-1-1-0:(R)'], { stdio: 'ignore', windowsHide: true });
      lockedWithAcl = true;
    } catch {
      /* continue without ACL test if denied by environment */
    }
  }

  try {
    const found = scanLaunchers(dir);
    const expected = lockedWithAcl ? ['Alpha', 'Exact64K', 'Zeta'] : ['Alpha', 'Exact64K', 'Locked', 'Zeta'];
    assert.deepEqual(
      found.map((l) => l.name),
      expected,
    );
  } finally {
    if (lockedWithAcl) {
      execFileSync('icacls', [locked, '/remove:d', '*S-1-1-0'], { stdio: 'ignore', windowsHide: true });
    }
  }

  assert.deepEqual(scanLaunchers(join(dir, 'does-not-exist')), []);
});

test('freeVramMiB resolves to null or a non-negative integer within its timeout', async () => {
  const started = Date.now();
  const vram = await freeVramMiB();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 4_000, `freeVramMiB took ${elapsed}ms`);
  assert.ok(vram === null || (typeof vram === 'number' && Number.isInteger(vram) && vram >= 0), String(vram));
});

test(
  'LocalServer starts a script in a folder with spaces and &, passes --no-pause, waits past 503, and kills the tree on stop',
  { skip: process.platform !== 'win32', timeout: 20_000 },
  async () => {
    const port = await getFreePort();
    const dir = join(makeTempDir('halo-run-'), 'models & scripts');
    const launcher = writeMockLauncher(dir, {
      scriptName: 'Start Gemma & Local.cmd',
      port,
      loadingCount: 2,
      logLine: 'loading tensors into memory',
      oemBytes: true,
    });

    const states: ServerState[] = [];
    const server = new LocalServer({ onChange: (s) => states.push(s), startTimeoutMs: 10_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    assert.deepEqual(server.state(), { state: 'stopped' });
    const ready = await server.start(launcher);
    assert.equal(ready.state, 'ready');
    if (ready.state === 'ready') {
      assert.equal(ready.owned, true);
      assert.equal(ready.baseUrl, `http://127.0.0.1:${port}/v1`);
    }

    const startingStates = states.filter((s) => s.state === 'starting');
    assert.ok(startingStates.length > 0, 'expected starting states before ready');
    assert.ok(
      startingStates.some((s) => s.state === 'starting' && s.lastLine.includes('loading tensors')),
      'expected stdout output to update starting.lastLine',
    );

    // Verify cwd was set to the script folder and --no-pause reached the script.
    const info = (await fetch(`http://127.0.0.1:${port}/info`).then((r) => r.json())) as {
      cwd: string;
      args: string[];
    };
    assert.equal(info.cwd.toLowerCase(), dir.toLowerCase());
    assert.deepEqual(info.args, ['--no-pause']);

    await server.stop();
    assert.deepEqual(server.state(), { state: 'stopped' });
    // After stop(), the grandchild node process must be dead, not just cmd.exe.
    assert.equal(await isPortReachable(port), false);
  },
);

test(
  'LocalServer attaches as owned:false when /health already answers ok, and stop() leaves it running',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const external = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => external.listen(0, '127.0.0.1', () => resolve()));
    const port = (external.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => external.close(() => resolve())));

    const dir = makeTempDir('halo-existing-');
    const marker = join(dir, 'should-not-exist.txt');
    const launcher = writeMockLauncher(dir, { scriptName: 'Start Existing.cmd', port, markerFile: marker });

    const states: ServerState[] = [];
    const server = new LocalServer({ onChange: (s) => states.push(s), startTimeoutMs: 5_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    const result = await server.start(launcher);
    assert.deepEqual(result, {
      state: 'ready',
      launcher,
      owned: false,
      baseUrl: `http://127.0.0.1:${port}/v1`,
    });
    assert.equal(existsSync(marker), false, 'script must not be spawned when server is already healthy');

    await server.stop();
    assert.deepEqual(server.state(), { state: 'stopped' });
    assert.equal(await isPortReachable(port), true, 'stop() must never kill a server it did not start');
  },
);

test(
  'LocalServer reports error with the last three non-empty output lines when the launcher exits early (including > 200 lines and OEM bytes)',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-early-exit-');
    const printerJs = join(dir, 'fail.mjs');
    writeFileSync(
      printerJs,
      [
        'for (let i = 1; i <= 210; i++) console.log("diag-" + i);',
        'process.stdout.write(Buffer.from([0x80, 0x9f, 0xe0, 0xff, 0x0d, 0x0a]));',
        'console.log("Checking VRAM...");',
        'console.log("Need 14600 MiB of free VRAM. Available: 900 MiB.");',
        'console.log("");',
        'console.log("   ");',
        'process.exit(1);',
      ].join('\n'),
      'utf8',
    );
    const scriptPath = join(dir, 'Start Failing.cmd');
    writeFileSync(
      scriptPath,
      [
        '@echo off',
        `"${process.execPath}" "%~dp0fail.mjs"`,
        'if /i not "%~1"=="--no-pause" pause',
        'exit /b 1',
        '',
      ].join('\r\n'),
      'utf8',
    );

    const launcher: Launcher = { path: scriptPath, name: 'Failing', host: '127.0.0.1', port, slots: 1, vision: false };
    const server = new LocalServer({ onChange: () => {}, startTimeoutMs: 10_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    const result = await server.start(launcher);
    assert.equal(result.state, 'error');
    if (result.state === 'error') {
      const lines = result.message.split('\n');
      assert.equal(lines.length, 3, `expected 3 joined lines, got: ${JSON.stringify(result.message)}`);
      assert.equal(lines[1], 'Checking VRAM...');
      assert.equal(lines[2], 'Need 14600 MiB of free VRAM. Available: 900 MiB.');
    }
  },
);

test(
  'LocalServer transitions from ready to error when an owned process dies unexpectedly',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-crash-');
    const launcher = writeMockLauncher(dir, { scriptName: 'Start Crasher.cmd', port });

    let resolveError!: (state: ServerState) => void;
    const errorSeen = new Promise<ServerState>((resolve) => {
      resolveError = resolve;
    });
    const server = new LocalServer({
      onChange: (s) => {
        if (s.state === 'error') resolveError(s);
      },
      startTimeoutMs: 10_000,
      pollMs: 50,
    });
    cleanups.push(() => server.stop());

    const ready = await server.start(launcher);
    assert.equal(ready.state, 'ready');

    await fetch(`http://127.0.0.1:${port}/crash`);
    const crashed = await errorSeen;
    assert.equal(crashed.state, 'error');
    if (crashed.state === 'error') {
      assert.match(crashed.message, /CUDA out of memory/);
    }
    assert.equal(server.state().state, 'error');
  },
);

test(
  'LocalServer stops a running owned server before starting another one (even on the same port)',
  { skip: process.platform !== 'win32', timeout: 20_000 },
  async () => {
    const portA = await getFreePort();
    const portB = await getFreePort();
    const dir = makeTempDir('halo-switch-');
    const launcherA = writeMockLauncher(dir, { scriptName: 'Start Model A.cmd', port: portA, id: 'A' });
    const launcherB = writeMockLauncher(dir, { scriptName: 'Start Model B.cmd', port: portB, id: 'B' });
    const launcherB2 = writeMockLauncher(dir, { scriptName: 'Start Model B2.cmd', port: portB, id: 'B2' });

    const server = new LocalServer({ onChange: () => {}, startTimeoutMs: 10_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    const resA = await server.start(launcherA);
    assert.equal(resA.state, 'ready');
    assert.equal(await isPortReachable(portA), true);

    // Switching to another port stops A first.
    const resB = await server.start(launcherB);
    assert.equal(resB.state, 'ready');
    assert.equal(await isPortReachable(portA), false, 'first owned server must be stopped');
    assert.equal(await isPortReachable(portB), true);

    // Switching to a different launcher on the SAME port stops B before probing /health.
    const resB2 = await server.start(launcherB2);
    assert.equal(resB2.state, 'ready');
    if (resB2.state === 'ready') assert.equal(resB2.owned, true);
    const info = (await fetch(`http://127.0.0.1:${portB}/info`).then((r) => r.json())) as { id: string };
    assert.equal(info.id, 'B2');

    await server.stop();
  },
);

test(
  'LocalServer returns the exact same promise for concurrent start() calls of the same launcher',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-dedup-');
    const marker = join(dir, 'starts.log');
    const launcher = writeMockLauncher(dir, {
      scriptName: 'Start Slow.cmd',
      port,
      delayListenMs: 250,
      markerFile: marker,
    });

    const server = new LocalServer({ onChange: () => {}, startTimeoutMs: 10_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    const p1 = server.start(launcher);
    const p2 = server.start(launcher);
    assert.strictEqual(p1, p2, 'second start() must return the exact same Promise');

    await new Promise((r) => setTimeout(r, 60));
    const p3 = server.start(launcher);
    assert.strictEqual(p3, p1, 'start() while still starting must return the exact same Promise');

    const result = await p1;
    assert.equal(result.state, 'ready');
    assert.equal(readFileSync(marker, 'utf8').trim().split(/\r?\n/).length, 1, 'launcher must only spawn once');

    await server.stop();
  },
);

test(
  'stop() during starting cancels cleanly and ends in stopped, never error',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-cancel-');
    const launcher = writeMockLauncher(dir, { scriptName: 'Start NeverReady.cmd', port, loadingCount: 9999 });

    const states: ServerState[] = [];
    let resolveStarting!: () => void;
    const sawStarting = new Promise<void>((resolve) => {
      resolveStarting = resolve;
    });

    const server = new LocalServer({
      onChange: (s) => {
        states.push(s);
        if (s.state === 'starting' && s.lastLine.includes('listening on')) resolveStarting();
      },
      startTimeoutMs: 15_000,
      pollMs: 50,
    });
    cleanups.push(() => server.stop());

    const startPromise = server.start(launcher);
    await sawStarting;

    await server.stop();
    const startResult = await startPromise;

    assert.deepEqual(server.state(), { state: 'stopped' });
    assert.deepEqual(startResult, { state: 'stopped' });
    assert.equal(
      states.some((s) => s.state === 'error'),
      false,
      `stop() during starting must not emit error, saw: ${JSON.stringify(states.map((s) => s.state))}`,
    );
    assert.equal(await isPortReachable(port), false, 'cancelled server process tree must be dead');
  },
);

test(
  'LocalServer times out when /health stays 503 past startTimeoutMs and cleans up the child tree',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-timeout-');
    const launcher = writeMockLauncher(dir, { scriptName: 'Start Stuck.cmd', port, loadingCount: 9999 });

    const server = new LocalServer({ onChange: () => {}, startTimeoutMs: 400, pollMs: 50 });
    cleanups.push(() => server.stop());

    const result = await server.start(launcher);
    assert.equal(result.state, 'error');
    if (result.state === 'error') {
      assert.match(result.message, /timed out/i);
    }
    assert.equal(await isPortReachable(port), false, 'timed out server process tree must be killed');
  },
);

test(
  'LocalServer dials loopback when launcher host is 0.0.0.0',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-wildcard-');
    const launcher = writeMockLauncher(dir, { scriptName: 'Start Wildcard.cmd', port, host: '0.0.0.0' });

    const server = new LocalServer({ onChange: () => {}, startTimeoutMs: 10_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    const result = await server.start(launcher);
    assert.equal(result.state, 'ready');
    if (result.state === 'ready') {
      assert.equal(result.baseUrl, `http://127.0.0.1:${port}/v1`);
    }
    await server.stop();
  },
);

test(
  'LocalServer still detects a crash after re-calling start() on an already-ready owned launcher',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-restart-same-');
    const marker = join(dir, 'starts.log');
    const launcher = writeMockLauncher(dir, { scriptName: 'Start Same.cmd', port, markerFile: marker });

    let resolveError!: (state: ServerState) => void;
    const errorSeen = new Promise<ServerState>((resolve) => {
      resolveError = resolve;
    });
    const server = new LocalServer({
      onChange: (s) => {
        if (s.state === 'error') resolveError(s);
      },
      startTimeoutMs: 10_000,
      pollMs: 50,
    });
    cleanups.push(() => server.stop());

    const first = await server.start(launcher);
    assert.equal(first.state, 'ready');
    const second = await server.start(launcher);
    assert.equal(second.state, 'ready');
    assert.equal(readFileSync(marker, 'utf8').trim().split(/\r?\n/).length, 1, 'already-ready launcher should not restart');

    await fetch(`http://127.0.0.1:${port}/crash`);
    const crashed = await errorSeen;
    assert.equal(crashed.state, 'error');
    assert.equal(server.state().state, 'error');
  },
);

test(
  'LocalServer cancels an in-flight start when switching to a different launcher',
  { skip: process.platform !== 'win32', timeout: 20_000 },
  async () => {
    const portA = await getFreePort();
    const portB = await getFreePort();
    const dir = makeTempDir('halo-switch-starting-');
    const launcherA = writeMockLauncher(dir, { scriptName: 'Start SlowA.cmd', port: portA, loadingCount: 9999 });
    const launcherB = writeMockLauncher(dir, { scriptName: 'Start FastB.cmd', port: portB, id: 'B' });

    const states: ServerState[] = [];
    let resolveStartingA!: () => void;
    const sawStartingA = new Promise<void>((resolve) => {
      resolveStartingA = resolve;
    });

    const server = new LocalServer({
      onChange: (s) => {
        states.push(s);
        if (s.state === 'starting' && s.launcher.path === launcherA.path && s.lastLine.includes('listening on')) {
          resolveStartingA();
        }
      },
      startTimeoutMs: 10_000,
      pollMs: 50,
    });
    cleanups.push(() => server.stop());

    const startA = server.start(launcherA);
    await sawStartingA;

    const resB = await server.start(launcherB);
    const resA = await startA;
    assert.equal(resA.state, 'stopped');
    assert.equal(resB.state, 'ready');
    assert.equal(states.some((s) => s.state === 'error'), false);
    assert.equal(await isPortReachable(portA), false, 'cancelled first launcher must be dead');
    assert.equal(await isPortReachable(portB), true);

    await server.stop();
  },
);

test(
  'LocalServer requires 200 with {"status":"ok"} on /health and ignores other 200 payloads',
  { skip: process.platform !== 'win32', timeout: 15_000 },
  async () => {
    const port = await getFreePort();
    const dir = makeTempDir('halo-health-json-');
    const jsPath = join(dir, 'health.mjs');
    writeFileSync(
      jsPath,
      [
        "import { createServer } from 'node:http';",
        'let n = 0;',
        'createServer((req, res) => {',
        "  if (req.url !== '/health') return void res.writeHead(404).end();",
        '  n++;',
        "  if (n === 1) return void res.writeHead(200).end('ok');",
        "  if (n === 2) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'loading' }));",
        "  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }));",
        `}).listen(${port}, '127.0.0.1');`,
      ].join('\n'),
      'utf8',
    );
    const scriptPath = join(dir, 'Start HealthCheck.cmd');
    writeFileSync(scriptPath, `@echo off\r\n"${process.execPath}" "%~dp0health.mjs"\r\n`, 'utf8');

    const launcher: Launcher = { path: scriptPath, name: 'HealthCheck', host: '127.0.0.1', port, slots: 1, vision: false };
    const server = new LocalServer({ onChange: () => {}, startTimeoutMs: 10_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    const result = await server.start(launcher);
    assert.equal(result.state, 'ready');
    await server.stop();
  },
);

test(
  'LocalServer returns error without throwing when the launcher folder does not exist',
  { skip: process.platform !== 'win32', timeout: 10_000 },
  async () => {
    const port = await getFreePort();
    const missing = join(makeTempDir('halo-missing-'), 'no-such-folder', 'Start Gone.cmd');
    const launcher: Launcher = { path: missing, name: 'Gone', host: '127.0.0.1', port, slots: 1, vision: false };
    const server = new LocalServer({ onChange: () => {}, startTimeoutMs: 5_000, pollMs: 50 });
    cleanups.push(() => server.stop());

    const result = await server.start(launcher);
    assert.equal(result.state, 'error');
    if (result.state === 'error') {
      assert.ok(result.message.length > 0);
    }
  },
);

test('another model already on that port is said out loud, not taken for the one that was asked for', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/health' ? { status: 'ok' } : { data: [{ id: 'some-other-model' }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const local = new LocalServer({ onChange: () => {} });
  const launcher = { path: 'C:\\none.bat', name: 'Mine', alias: 'my-model', host: '127.0.0.1', port, slots: 1, vision: false };
  try {
    const taken = await local.start(launcher);
    assert.equal(taken.state, 'error');
    assert.match(taken.state === 'error' ? taken.message : '', /some-other-model/);
    assert.equal((await local.start({ ...launcher, alias: 'some-other-model' })).state, 'ready');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('a launcher for embeddings is not offered: nobody can talk to it', () => {
  assert.equal(parseLauncher('C:\\x\\Start Embeddings.bat', 'llama-server --model e.gguf --port 9950 --embeddings\r\n'), null);
});
