/**
 * The installer, run the way somebody runs it: install one version, make a bot, install the next version
 * over it, find the bot still there, uninstall, and look at what is left.
 *
 *   node scripts/verify-install.mjs "<older>\Halo Bot Setup 0.2.0.exe" "<newer>\Halo Bot Setup 0.3.0.exe"
 *
 * It installs for this Windows account only (/currentuser), into a folder of its own, and starts the app
 * hidden on a data folder of its own, so the owner's %APPDATA%\Halo Bot is never opened. It refuses to run
 * when a Halo Bot is installed already, for this account or for all users, or when its shortcuts are there:
 * an install over an install replaces it.
 *
 * What it put on the computer it takes back, also when a check fails or the run is stopped: the install,
 * its entry in Installed apps, its shortcuts, the copy of the installer, the box profiles the app made,
 * and the temp folder. Nothing it did not make.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

const [older, newer] = process.argv.slice(2).map((p) => resolve(p));
const isFile = (p) => Boolean(p) && existsSync(p) && statSync(p).isFile();
if (!isFile(older) || !isFile(newer)) {
  console.error('Usage: node scripts/verify-install.mjs <older Setup.exe> <newer Setup.exe>');
  process.exit(2);
}

const exe = 'Halo Bot.exe';
let failures = 0;
function check(ok, what, detail = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${ok ? '' : `\n        ${String(detail).slice(0, 600)}`}`);
  if (!ok) failures += 1;
}
/** Thrown when a step failed so badly that the checks after it would only test nothing. */
class Stop extends Error {}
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
/** A path as Windows means it: its long form, any case. Null for nothing, so that nothing matches it. */
function canonical(path) {
  if (!path) return null;
  let full = resolve(path);
  try {
    full = realpathSync.native(full);
  } catch {
    /* not there (any more): compare it as written */
  }
  return full.replace(/[\\/]+$/, '').toLowerCase();
}
const within = (path, folder) => {
  const [p, f] = [canonical(path), canonical(folder)];
  return Boolean(p && f && (p === f || p.startsWith(`${f}${sep}`)));
};
/** A folder as Windows knows it, not as an environment variable that may be missing says it. */
function knownFolder(name) {
  const path = powershell(`[Environment]::GetFolderPath('${name}')`);
  if (!path) throw new Error(`Windows names no ${name} folder`);
  return path;
}

/**
 * Every Halo Bot in Installed apps, for this account and for all users. The installer names the entry with
 * its version ("Halo Bot 0.3.0") and keeps the folder under Software\<the same id>, not in the entry: a
 * first version of this check looked for the bare name and the entry's folder, found nothing, and left an
 * install behind.
 */
function installed() {
  const json = powershell(
    "@(foreach ($hive in 'HKCU','HKLM') { foreach ($view in 'Software','Software\\WOW6432Node') { Get-ChildItem \"${hive}:\\$view\\Microsoft\\Windows\\CurrentVersion\\Uninstall\" -ErrorAction SilentlyContinue | ForEach-Object { $e = Get-ItemProperty -LiteralPath $_.PSPath; if ($e.DisplayName -like 'Halo Bot*') { [pscustomobject]@{ Hive = $hive; Id = $_.PSChildName; DisplayName = $e.DisplayName; DisplayVersion = $e.DisplayVersion; UninstallString = $e.UninstallString; InstallLocation = (Get-ItemProperty -LiteralPath (\"${hive}:\\Software\\\" + $_.PSChildName) -ErrorAction SilentlyContinue).InstallLocation } } } } }) | ConvertTo-Json -Compress",
  );
  return json ? [JSON.parse(json)].flat() : [];
}
const uninstallerOf = (entry) => /"([^"]+)"/.exec(entry?.UninstallString ?? '')?.[1];
const versionOf = (file) => (isFile(file) ? powershell(`(Get-Item -LiteralPath ${quoted(file)}).VersionInfo.ProductVersion`) : '');
const newerThan = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split(/[.-]/).slice(0, 4).map(Number));
  for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};
const targetOf = (lnk) => (isFile(lnk) ? powershell(`(New-Object -ComObject WScript.Shell).CreateShortcut(${quoted(lnk)}).TargetPath`) : null);
const sha = (file) => (isFile(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);

// Windows keeps "start with Windows" by the app's id, and the app sets it at every start. A copy started
// here must not leave the owner's own setting switched off.
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const startsWithWindows = () => / REG_SZ +(.+?)\r?\n/.exec(spawnSync('reg', ['query', RUN, '/v', 'com.halo.bot'], { encoding: 'utf8' }).stdout ?? '')?.[1];

const shortcuts = [join(knownFolder('Programs'), 'Halo Bot.lnk'), join(knownFolder('Desktop'), 'Halo Bot.lnk')];
const ownData = join(knownFolder('ApplicationData'), 'Halo Bot');
// The installer keeps a copy of itself here for an updater that Halo does not have.
const updaterCopy = join(knownFolder('LocalApplicationData'), 'halo-bot-updater');
const updaterFile = join(updaterCopy, 'installer.exe');

const already = installed();
if (already.length > 0 || shortcuts.some(existsSync)) {
  console.error(`Halo Bot is installed here (${already.map((e) => `${e.DisplayName}, ${e.Hive}`).join('; ') || shortcuts.filter(existsSync).join(', ')}). This check would replace it and then remove it, so it stops here.`);
  process.exit(2);
}
const ownDataThere = existsSync(ownData);
const updaterCopyThere = existsSync(updaterCopy);
const wasStarting = startsWithWindows();

let root = null;
let dir = null;
let data = null;
const started = [];
const helpers = [];
/** Whether an entry is the install this run made, by where its uninstaller is. */
const ours = (entry) => entry?.Hive === 'HKCU' && within(uninstallerOf(entry), dir);

function install(setup) {
  // NSIS reads /D= to the end of the line and takes no quotes; /currentuser keeps an elevated run from
  // installing for every user over somebody's install.
  const run = spawnSync(setup, ['/S', '/currentuser', `/D=${dir}`], { timeout: 300_000 });
  return { ok: run.status === 0, detail: `exit ${run.status}${run.error ? `, ${run.error.message}` : ''}` };
}
/** Starts the installed app out of sight, on the data folder of this check, with a way in for this script. */
function start() {
  if (!isFile(join(dir, exe))) return null;
  mkdirSync(data, { recursive: true });
  rmSync(join(data, 'DevToolsActivePort'), { force: true });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(join(dir, exe), ['--hidden', `--user-data-dir=${data}`, '--remote-debugging-port=0'], { env, stdio: 'ignore' });
  child.on('error', () => {});
  started.push(child);
  return child;
}
async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  await until(() => child.exitCode !== null || child.signalCode !== null, 10_000);
}
const logOf = () => (existsSync(join(data, 'logs')) ? readdirSync(join(data, 'logs')).map((f) => readFileSync(join(data, 'logs', f), 'utf8')).join('') : '');

/** Runs expressions in the window of the started app. Every call gives up after 20 s or when the window goes. */
async function windowOf() {
  const port = await until(() => isFile(join(data, 'DevToolsActivePort')) && readFileSync(join(data, 'DevToolsActivePort'), 'utf8').split('\n')[0]?.trim(), 30_000);
  const page =
    port &&
    (await until(async () => {
      try {
        return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page' && t.url.startsWith('file:'));
      } catch {
        return null;
      }
    }));
  if (!page) return null;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((open, fail) => Object.assign(socket, { onopen: open, onerror: fail }));
  let id = 0;
  const send = (method, params = {}) =>
    new Promise((answer) => {
      const mine = ++id;
      const done = (value) => {
        clearTimeout(timer);
        socket.removeEventListener('message', heard);
        socket.removeEventListener('close', gone);
        answer(value);
      };
      const heard = ({ data: text }) => {
        const message = JSON.parse(text);
        if (message.id === mine) done(message.result ?? message.error);
      };
      const gone = () => done({});
      const timer = setTimeout(gone, 20_000);
      socket.addEventListener('message', heard);
      socket.addEventListener('close', gone);
      socket.send(JSON.stringify({ id: mine, method, params }));
    });
  const run = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }))?.result?.value;
  if (!(await until(() => run('typeof window.halo === "object"'), 20_000))) return null;
  return { run, close: () => socket.close() };
}

// A bot made without a description, as one with a role does a first turn at once and would call whatever
// model server answers on this computer. The description is put on afterwards, which starts nothing.
const BOT = { name: 'Lantern', title: 'Keeps the evening notes' };
const DESCRIPTION = 'A bot made by the older version.';
const ROUTINE = { name: 'Evening notes', prompt: 'Read notes.txt and say what changed.', daily_at: '21:00', enabled: false };
const NOTE = `Written before the update, ${new Date().toISOString()}.\n`;

let cleaned = false;
async function cleanUp() {
  if (cleaned) return;
  cleaned = true;
  const step = async (what, act) => {
    try {
      await act();
    } catch (error) {
      console.log(`  (could not ${what}: ${error.message})`);
    }
  };
  await step('stop the app', async () => {
    for (const child of started) await stop(child);
  });
  // Each box the app confined has a profile of its own in Windows, kept until somebody forgets it.
  await step('forget the box profiles', () => {
    const helper = helpers.find(isFile) ?? [join(dir ?? '', 'resources', 'halo-box.exe'), resolve('build', 'halo-box.exe')].find(isFile);
    const boxes = data && existsSync(join(data, 'agents')) ? readdirSync(join(data, 'agents')).map((id) => join(data, 'agents', id, 'box')) : [];
    for (const box of [...(data ? [join(data, 'confinement-probe')] : []), ...boxes]) if (helper) spawnSync(helper, ['--forget', box], { windowsHide: true });
  });
  await step('put back "start with Windows"', () => {
    if (startsWithWindows() !== wasStarting) {
      execFileSync('reg', wasStarting ? ['add', RUN, '/v', 'com.halo.bot', '/d', wasStarting, '/f'] : ['delete', RUN, '/v', 'com.halo.bot', '/f'], { stdio: 'ignore' });
    }
  });
  // Left behind by a failed run: take out what this run put there and nothing else, so the owner is not
  // left with a dead entry in Installed apps and shortcuts to a folder that is about to go.
  await step('take out the install', async () => {
    if (!dir) return;
    for (const entry of installed().filter(ours)) {
      const uninstaller = uninstallerOf(entry);
      if (isFile(uninstaller)) {
        spawnSync(uninstaller, ['/currentuser', '/S'], { timeout: 120_000 });
        await until(() => installed().every((e) => e.Id !== entry.Id), 30_000);
      }
      if (installed().some((e) => e.Id === entry.Id && ours(e))) {
        for (const key of [`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${entry.Id}`, `HKCU\\Software\\${entry.Id}`]) spawnSync('reg', ['delete', key, '/f'], { stdio: 'ignore' });
      }
    }
  });
  await step('take out the shortcuts', () => {
    for (const lnk of shortcuts) if (dir && within(targetOf(lnk), dir)) rmSync(lnk, { force: true });
  });
  await step('take out the copy of the installer', () => {
    if (updaterCopyThere) return;
    rmSync(updaterFile, { force: true });
    if (existsSync(updaterCopy) && readdirSync(updaterCopy).length === 0) rmdirSync(updaterCopy);
  });
  if (!ownDataThere && existsSync(ownData)) console.log(`  (the owner's data folder appeared during the run and is left as it is: ${ownData})`);
  await step('delete the temp folder', async () => {
    await wait(1000);
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    console.log(`\nStopped by ${signal}; taking back what this run put here.`);
    void cleanUp().finally(() => process.exit(130));
  });
}

try {
  root = mkdtempSync(join(tmpdir(), 'halo-install-'));
  if (/\s/.test(root)) throw new Stop(`the temp folder has a space in it, which /D= cannot take: ${root}`);
  dir = join(root, 'app');
  data = join(root, 'data');

  console.log(`The older version, ${older}`);
  const first = install(older);
  check(first.ok, 'installs without a window', first.detail);
  const listed = installed();
  check(listed.length === 1 && ours(listed[0]) && canonical(listed[0].InstallLocation) === canonical(dir), 'is listed once, for this account, in the folder it was told', JSON.stringify(listed));
  if (!isFile(join(dir, exe))) throw new Stop('the older version is not there to start');
  helpers.push(join(dir, 'resources', 'halo-box.exe'));
  const oldVersion = versionOf(join(dir, exe));
  check(isFile(join(dir, 'resources', 'halo-box.exe')), 'has its box helper beside it');
  check(shortcuts.every((lnk) => canonical(targetOf(lnk)) === canonical(join(dir, exe))), 'has a shortcut on the desktop and in the Start menu, pointing at it', shortcuts.map(targetOf).join(' | '));

  const old = start();
  const before = await windowOf();
  if (!before) throw new Stop('the older version opened no window to make a bot in');
  const agent = await before.run(`window.halo.createAgent(${JSON.stringify(BOT)})`);
  const described = agent?.id && (await before.run(`window.halo.updateAgent(${JSON.stringify(agent.id)}, ${JSON.stringify({ description: DESCRIPTION })})`));
  const routine = agent?.id && (await before.run(`window.halo.saveRoutine(${JSON.stringify({ ...ROUTINE, agentId: agent.id })})`));
  const greeting = agent?.id && (await before.run(`window.halo.transcript(${JSON.stringify(agent.id)})`))?.messages?.at(-1)?.text;
  check(Boolean(agent?.id && described?.description === DESCRIPTION && routine?.id && greeting), 'the older version makes a bot, describes it, gives it a routine and greets in its chat', JSON.stringify({ agent, routine, greeting }));
  before.close();
  await stop(old);
  if (!agent?.id) throw new Stop('there is no bot to look for after the update');
  const botDir = join(data, 'agents', agent.id);
  check(isFile(join(botDir, 'agent.json')), 'and writes it to the bot\'s folder itself', readdirSync(data).join(', '));
  const box = join(botDir, 'box');
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'notes.txt'), NOTE);
  const noteSha = sha(join(box, 'notes.txt'));
  check(isFile(updaterFile) || updaterCopyThere, 'the older version leaves a copy of its installer in the local app data, as it always did', updaterFile);

  console.log(`\nThe newer version over it, ${newer}`);
  const second = install(newer);
  check(second.ok, 'installs over it without a window', second.detail);
  const relisted = installed();
  const newVersion = versionOf(join(dir, exe));
  check(relisted.length === 1 && ours(relisted[0]) && newerThan(newVersion, oldVersion) && !newerThan(newVersion, relisted[0].DisplayVersion) && !newerThan(relisted[0].DisplayVersion, newVersion), `is listed once, as ${newVersion} where ${oldVersion} was`, JSON.stringify(relisted));
  check(canonical(relisted[0]?.InstallLocation) === canonical(dir), 'in the same folder');
  check(shortcuts.every((lnk) => canonical(targetOf(lnk)) === canonical(join(dir, exe))), 'the shortcuts still lead to it');
  check(updaterCopyThere || !existsSync(updaterFile), 'and the copy of the installer is gone', updaterFile);

  const now = start();
  const after = await windowOf();
  if (!after) throw new Stop('the newer version opened no window to look in');
  const seen = await after.run('window.halo.snapshot()');
  const bot = seen?.agents?.find((a) => a.id === agent.id);
  check(bot?.name === BOT.name && bot?.title === BOT.title && bot?.description === DESCRIPTION, 'the bot made by the older version is there, as it was described', JSON.stringify(bot ?? seen?.agents?.map((a) => a.name)));
  const kept = seen?.routines?.find((r) => r.id === routine?.id);
  check(kept?.agentId === agent.id && kept?.name === ROUTINE.name && kept?.prompt === ROUTINE.prompt && kept?.enabled === false && kept?.triggers?.length === 1, 'its routine too, the same and still switched off', JSON.stringify(kept));
  const chat = (await after.run(`window.halo.transcript(${JSON.stringify(agent.id)})`))?.messages?.map((m) => m.text) ?? [];
  check(chat.includes(greeting), 'and its chat', JSON.stringify(chat).slice(0, 300));
  const note = await after.run(`window.halo.readFile(${JSON.stringify(agent.id)}, 'notes.txt')`);
  check(note?.kind === 'text' && note?.text === NOTE, 'and the file in its box, as the newer version reads it', JSON.stringify(note ?? null).slice(0, 200));
  after.close();
  await stop(now);
  check(sha(join(box, 'notes.txt')) === noteSha, 'the file is the same on disk');
  check(readdirSync(data, { recursive: true }).every((f) => !/\.corrupt-/.test(String(f))), 'nothing of the older version\'s was put aside as unreadable');
  const lines = logOf().split('\n');
  check(lines.filter((line) => /"event":"app\.start"/.test(line)).length >= 2, 'both versions wrote to the log', lines.slice(-3).join('\n'));
  const errors = lines.filter((line) => /"level":"error"/.test(line));
  check(errors.length === 0, 'and neither logged an error', errors.slice(0, 3).join('\n'));

  console.log('\nUninstalled');
  const uninstaller = uninstallerOf(relisted[0]);
  check(isFile(uninstaller) && ours(relisted[0]), 'the uninstaller is where Windows says, in our folder', relisted[0]?.UninstallString);
  // A copy put back where the installer keeps it, to see that the uninstaller takes it too.
  if (!updaterCopyThere) {
    mkdirSync(updaterCopy, { recursive: true });
    writeFileSync(updaterFile, 'a copy');
  }
  if (isFile(uninstaller) && ours(relisted[0])) spawnSync(uninstaller, ['/currentuser', '/S'], { timeout: 120_000 });
  // The uninstaller copies itself out of the folder and goes on from there, so it returns before it is done.
  check(Boolean(await until(() => !isFile(join(dir, exe)), 60_000)), 'the app is gone');
  check(!existsSync(dir) || readdirSync(dir).length === 0, 'and its folder is empty or gone', existsSync(dir) ? readdirSync(dir).join(', ') : '');
  check(Boolean(await until(() => installed().length === 0, 30_000)), 'and so is its line in the installed apps');
  check(spawnSync('reg', ['query', `HKCU\\Software\\${relisted[0]?.Id}`], { stdio: 'ignore' }).status !== 0, 'and the key where it kept its folder');
  check(shortcuts.every((lnk) => !existsSync(lnk)), 'and its shortcuts', shortcuts.filter(existsSync).join(', '));
  check(updaterCopyThere || !existsSync(updaterCopy), 'and the copy of the installer', updaterCopy);
  check(isFile(join(box, 'notes.txt')) && isFile(join(botDir, 'agent.json')), 'the bots stay: uninstalling takes the program, not the work');
  check(ownDataThere || !existsSync(ownData), 'the owner\'s data folder was never made', ownData);
} catch (error) {
  check(false, error instanceof Stop ? `stopped: ${error.message}` : 'the check itself broke', error instanceof Stop ? '' : error.stack);
} finally {
  await cleanUp();
}

console.log(`\n${failures ? `${failures} check(s) failed.` : 'All checks passed.'}`);
process.exit(failures ? 1 : 0);
