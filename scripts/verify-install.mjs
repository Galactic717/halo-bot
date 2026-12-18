/**
 * The installer, run the way somebody runs it: install one version, make a bot, install the next version
 * over it, find the bot still there, uninstall, and look at what is left.
 *
 *   node scripts/verify-install.mjs "<older>\Halo Bot Setup 0.2.0.exe" "<newer>\Halo Bot Setup 0.3.0.exe"
 *
 * It installs for this Windows account only, into a folder of its own, and starts the app hidden on a data
 * folder of its own, so the owner's %APPDATA%\Halo Bot is never opened. An install over an install replaces
 * it, so it refuses to start when a Halo Bot is installed for this account already.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [older, newer] = process.argv.slice(2).map((p) => resolve(p));
if (!older || !newer || !existsSync(older) || !existsSync(newer)) {
  console.error('Usage: node scripts/verify-install.mjs <older Setup.exe> <newer Setup.exe>');
  process.exit(2);
}

const exe = 'Halo Bot.exe';
let failures = 0;
function check(ok, what, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${ok ? '' : `\n        ${String(detail).slice(0, 600)}`}`);
  if (!ok) failures += 1;
}
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    const found = await what();
    if (found) return found;
  }
  return null;
}
const powershell = (script) => execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
const quoted = (text) => `'${text.replaceAll("'", "''")}'`;

/**
 * What Windows lists under "Installed apps" for this account as Halo Bot. The installer names the entry
 * with its version ("Halo Bot 0.3.0") and keeps the folder under HKCU\Software\<the same id>, not in the
 * entry: a first version of this check looked for the bare name and the entry's folder, found nothing,
 * and left an install behind.
 */
function installed() {
  const json = powershell(
    "@(Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' -ErrorAction SilentlyContinue | ForEach-Object { $e = Get-ItemProperty $_.PSPath; if ($e.DisplayName -like 'Halo Bot*') { [pscustomobject]@{ Id = $_.PSChildName; DisplayName = $e.DisplayName; DisplayVersion = $e.DisplayVersion; UninstallString = $e.UninstallString; InstallLocation = (Get-ItemProperty ('HKCU:\\Software\\' + $_.PSChildName) -ErrorAction SilentlyContinue).InstallLocation } } }) | ConvertTo-Json -Compress",
  );
  return json ? [JSON.parse(json)].flat() : [];
}
const uninstallerOf = (entry) => /"([^"]+)"/.exec(entry?.UninstallString ?? '')?.[1];
/** Whether an entry is the install this check made, by where its uninstaller is. */
const ours = (entry) => resolve(uninstallerOf(entry) ?? '').toLowerCase().startsWith(`${resolve(dir).toLowerCase()}\\`);
const versionOf = (file) => powershell(`(Get-Item -LiteralPath ${quoted(file)}).VersionInfo.ProductVersion`);
const shortcut = (where) => join(powershell(`[Environment]::GetFolderPath('${where}')`), 'Halo Bot.lnk');
const targetOf = (lnk) => (existsSync(lnk) ? powershell(`(New-Object -ComObject WScript.Shell).CreateShortcut(${quoted(lnk)}).TargetPath`) : null);
const shortcuts = [shortcut('Programs'), shortcut('Desktop')];

// Windows keeps "start with Windows" by the app's id, and the app sets it at every start. A copy started
// here must not leave the owner's own setting switched off.
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const startsWithWindows = () => / REG_SZ +(.+?)\r?\n/.exec(spawnSync('reg', ['query', RUN, '/v', 'com.halo.bot'], { encoding: 'utf8' }).stdout ?? '')?.[1];

if (installed().length > 0) {
  console.error('Halo Bot is installed for this account. This check would replace it and then remove it, so it stops here.');
  process.exit(2);
}
const ownData = join(process.env.APPDATA ?? '', 'Halo Bot');
const ownDataThere = existsSync(ownData);
// The installer keeps a copy of itself here for an updater that Halo does not have.
const updaterCopy = join(process.env.LOCALAPPDATA ?? '', 'halo-bot-updater');
const updaterCopyThere = existsSync(updaterCopy);
const wasStarting = startsWithWindows();
const root = mkdtempSync(join(tmpdir(), 'halo-install-'));
// NSIS reads /D= to the end of the line and takes no quotes, so a folder with a space in it cannot be named.
if (/\s/.test(root)) throw new Error(`The temp folder has a space in it: ${root}`);
const dir = join(root, 'app');
const data = join(root, 'data');
const started = [];

function install(setup) {
  const run = spawnSync(setup, ['/S', `/D=${dir}`], { timeout: 300_000 });
  return run.status;
}
/** Starts the installed app out of sight, on the data folder of this check, with a way in for this script. */
function start() {
  mkdirSync(data, { recursive: true });
  rmSync(join(data, 'DevToolsActivePort'), { force: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(join(dir, exe), ['--hidden', `--user-data-dir=${data}`, '--remote-debugging-port=0'], { env, stdio: 'ignore' });
  started.push(child);
  return child;
}
const stop = async (child) => {
  if (child.exitCode === null) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  await until(() => child.exitCode !== null || child.signalCode !== null, 10_000);
};
const logOf = () => (existsSync(join(data, 'logs')) ? readdirSync(join(data, 'logs')).map((f) => readFileSync(join(data, 'logs', f), 'utf8')).join('') : '');

/** Runs an expression in the window of the started app and hands back its value. */
async function windowOf() {
  const port = await until(() => existsSync(join(data, 'DevToolsActivePort')) && readFileSync(join(data, 'DevToolsActivePort'), 'utf8').split('\n')[0], 30_000);
  const page = port && (await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page' && t.url.startsWith('file:'))));
  if (!page) return null;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((open, fail) => Object.assign(socket, { onopen: open, onerror: fail }));
  let id = 0;
  const send = (method, params = {}) =>
    new Promise((answer) => {
      const mine = ++id;
      socket.addEventListener('message', ({ data: text }) => {
        const message = JSON.parse(text);
        if (message.id === mine) answer(message.result ?? message.error);
      });
      socket.send(JSON.stringify({ id: mine, method, params }));
    });
  const run = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value;
  // The window answers once its bridge is there.
  await until(() => run('typeof window.halo === "object"'), 20_000);
  return { run, close: () => socket.close() };
}

const BOT = { name: 'Lantern', title: 'Keeps the evening notes', description: 'A bot made by the older version.' };
const NOTE = `Written before the update, ${new Date().toISOString()}.\n`;
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

try {
  console.log(`The older version, ${older}`);
  check(install(older) === 0, 'installs without a window');
  const first = installed();
  check(first.length === 1 && ours(first[0]) && resolve(first[0].InstallLocation ?? '') === resolve(dir), 'is listed once, in the folder it was told', JSON.stringify(first));
  const oldVersion = versionOf(join(dir, exe));
  check(existsSync(join(dir, 'resources', 'halo-box.exe')), 'has its box helper beside it');
  check(shortcuts.every((lnk) => resolve(targetOf(lnk) ?? '') === resolve(join(dir, exe))), 'has a shortcut on the desktop and in the Start menu, pointing at it', shortcuts.map(targetOf).join(' | '));
  check(!existsSync(ownData) || ownDataThere, 'and started nothing on the owner\'s data');

  const old = start();
  const before = await windowOf();
  const agent = before && (await before.run(`window.halo.createAgent(${JSON.stringify(BOT)})`));
  const routine = agent && (await before.run(`window.halo.saveRoutine(${JSON.stringify({ agentId: agent.id, name: 'Evening notes', prompt: 'Read notes.txt and say what changed.', daily_at: '21:00', enabled: false })})`));
  check(Boolean(agent?.id && routine?.id), 'the older version makes a bot and a routine', JSON.stringify({ agent, routine }));
  before?.close();
  await stop(old);
  const box = agent && join(data, 'agents', agent.id, 'box');
  if (box) {
    mkdirSync(box, { recursive: true });
    writeFileSync(join(box, 'notes.txt'), NOTE);
  }
  const files = box ? readdirSync(join(data, 'agents', agent.id), { recursive: true }).length : 0;

  console.log(`\nThe newer version over it, ${newer}`);
  check(install(newer) === 0, 'installs over it without a window');
  const second = installed();
  const newVersion = versionOf(join(dir, exe));
  // The program says 0.3.0.0 and the list says 0.3.0: the same version, written two ways.
  const same = (a, b) => [0, 1, 2, 3].every((i) => Number(String(a).split('.')[i] ?? 0) === Number(String(b).split('.')[i] ?? 0));
  check(second.length === 1 && ours(second[0]) && same(second[0].DisplayVersion, newVersion) && !same(newVersion, oldVersion), `is listed once, as ${newVersion} where ${oldVersion} was`, JSON.stringify(second));
  check(resolve(second[0]?.InstallLocation ?? '') === resolve(dir), 'in the same folder');
  check(shortcuts.every((lnk) => resolve(targetOf(lnk) ?? '') === resolve(join(dir, exe))), 'the shortcuts still lead to it');

  const now = start();
  const after = await windowOf();
  const seen = after && (await after.run('window.halo.snapshot()'));
  const bot = seen?.agents?.find((a) => a.id === agent?.id);
  check(bot?.name === BOT.name && bot?.title === BOT.title, 'the bot made by the older version is there', JSON.stringify(seen?.agents?.map((a) => a.name)));
  check(seen?.routines?.some((r) => r.id === routine?.id && r.name === 'Evening notes' && r.enabled === false), 'its routine too, still switched off');
  const note = after && agent && (await after.run(`window.halo.readFile(${JSON.stringify(agent.id)}, 'notes.txt')`));
  check(JSON.stringify(note ?? '').includes('Written before the update'), 'and the file in its box, as the newer version reads it', JSON.stringify(note).slice(0, 200));
  after?.close();
  await stop(now);
  check(box && readFileSync(join(box, 'notes.txt'), 'utf8') === NOTE, 'the file is the same on disk');
  check(readdirSync(data, { recursive: true }).every((f) => !/\.corrupt-/.test(String(f))), 'nothing of the older version\'s was put aside as unreadable');
  const errors = logOf().split('\n').filter((line) => /"level":"error"/.test(line));
  check(errors.length === 0, 'the newer version logged no error starting on the older one\'s data', errors.slice(0, 3).join('\n'));
  check(files > 0 && Boolean(hash), 'the bot\'s folder was written by the older version', String(files));

  console.log('\nUninstalled');
  const uninstaller = uninstallerOf(second[0]);
  check(Boolean(uninstaller && existsSync(uninstaller) && ours(second[0])), 'the uninstaller is where Windows says', second[0]?.UninstallString);
  if (uninstaller) spawnSync(uninstaller, ['/S'], { timeout: 120_000 });
  // The uninstaller copies itself out of the folder and goes on from there, so it returns before it is done.
  check(Boolean(await until(() => !existsSync(join(dir, exe)), 60_000)), 'the app is gone');
  check(Boolean(await until(() => installed().length === 0, 30_000)), 'and so is its line in the installed apps');
  check(shortcuts.every((lnk) => !existsSync(lnk)), 'and its shortcuts', shortcuts.filter(existsSync).join(', '));
  check(updaterCopyThere || !existsSync(updaterCopy), 'and no copy of the installer is left in the local app data', updaterCopy);
  check(existsSync(join(data, 'agents', agent?.id ?? '-', 'box', 'notes.txt')), 'the bots stay: uninstalling takes the program, not the work');
  check(!existsSync(ownData) || ownDataThere, 'and the owner\'s data folder was never made');
} finally {
  for (const child of started) await stop(child);
  if (startsWithWindows() !== wasStarting) {
    execFileSync('reg', wasStarting ? ['add', RUN, '/v', 'com.halo.bot', '/d', wasStarting, '/f'] : ['delete', RUN, '/v', 'com.halo.bot', '/f'], { stdio: 'ignore' });
  }
  // Left behind by a failed run: take out what this run put there and nothing else, so the owner is not
  // left with a dead entry in Installed apps and shortcuts to a folder that is about to go.
  for (const entry of installed().filter(ours)) {
    const uninstaller = uninstallerOf(entry);
    if (existsSync(uninstaller)) {
      spawnSync(uninstaller, ['/S'], { timeout: 120_000 });
      await until(() => installed().every((e) => e.Id !== entry.Id), 30_000);
    }
    if (installed().some((e) => e.Id === entry.Id)) {
      for (const key of [`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${entry.Id}`, `HKCU\\Software\\${entry.Id}`]) spawnSync('reg', ['delete', key, '/f'], { stdio: 'ignore' });
    }
  }
  for (const lnk of shortcuts) if (resolve(targetOf(lnk) ?? '').toLowerCase().startsWith(`${resolve(dir).toLowerCase()}\\`)) rmSync(lnk, { force: true });
  if (!updaterCopyThere && existsSync(updaterCopy)) rmSync(updaterCopy, { recursive: true, force: true });
  if (!ownDataThere && existsSync(ownData)) rmSync(ownData, { recursive: true, force: true });
  await wait(1000);
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

console.log(`\n${failures ? `${failures} check(s) failed.` : 'All checks passed.'}`);
process.exit(failures ? 1 : 0);
