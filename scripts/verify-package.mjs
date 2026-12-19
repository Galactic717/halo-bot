/**
 * The packaged app, looked at the way somebody who was given it could look at it.
 *
 *   npm run package -- --dir && npm run verify:package
 *
 * What is in it and what is not, whose licences go with it, and whether the switches set in the program
 * itself do what they are there for. It starts copies of the app hidden, on folders of their own, and
 * breaks one of them on purpose.
 */
import { extractFile, listPackage } from '@electron/asar';
import fuseTool from '@electron/fuses';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve } from 'node:path';

const { FuseV1Options, getCurrentFuseWire } = fuseTool;
/** How a fuse is written into the program: the characters 1 and 0. */
const [ON, OFF] = [49, 48];

const app = resolve(process.argv[2] ?? 'release/win-unpacked');
const exe = 'Halo Bot.exe';
const asar = join(app, 'resources', 'app.asar');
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

// Windows keeps "start with Windows" by the app's id, and the app sets it at every start. A copy started
// here must not leave the owner's own one switched off, or pointing at a folder that is about to go.
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const startsWithWindows = () => / REG_SZ +(.+?)\r?\n/.exec(spawnSync('reg', ['query', RUN, '/v', 'com.halo.bot'], { encoding: 'utf8' }).stdout ?? '')?.[1];

/** Starts a copy of the app out of sight, on an empty folder of its own, with a way in for this script. */
function start(dir, data, env = {}) {
  mkdirSync(data, { recursive: true });
  const own = { ...process.env, ...env };
  delete own.ELECTRON_RUN_AS_NODE;
  return spawn(join(dir, exe), ['--hidden', `--user-data-dir=${data}`, '--remote-debugging-port=0'], { env: own, stdio: 'ignore' });
}
const stop = (child) => child.exitCode === null && spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
const logOf = (data) => (existsSync(join(data, 'logs')) ? readdirSync(join(data, 'logs')).map((f) => readFileSync(join(data, 'logs', f), 'utf8')).join('') : '');

/** The window of a started copy, by the port Chromium wrote down. */
async function windowOf(data) {
  const port = await until(() => existsSync(join(data, 'DevToolsActivePort')) && readFileSync(join(data, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  const page = port && (await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page' && t.url.startsWith('file:'))));
  if (!page) return null;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((open, fail) => Object.assign(socket, { onopen: open, onerror: fail }));
  let id = 0;
  return {
    send: (method, params = {}) =>
      new Promise((answer) => {
        const mine = ++id;
        socket.addEventListener('message', ({ data: text }) => {
          const message = JSON.parse(text);
          if (message.id === mine) answer(message.result ?? message.error);
        });
        // Asked to close, it may be gone before it has answered.
        socket.addEventListener('close', () => answer({}));
        socket.send(JSON.stringify({ id: mine, method, params }));
      }),
  };
}

console.log(`The packaged app, ${app}\n\nWhat is in it`);
const packed = listPackage(asar, { isPack: false }).map((f) => f.replaceAll('\\', '/').slice(1));
const expected = /^(?:package\.json|build(?:\/icon\.png)?|dist(?:\/main(?:\/(?:main|preload)\.cjs)?|\/renderer(?:\/index\.html|\/assets(?:\/[\w-]+\.(?:js|css))?)?)?)$/;
check(packed.includes('dist/main/main.cjs') && packed.includes('dist/renderer/index.html'), 'the app is there');
check(packed.every((f) => expected.test(f)), 'and nothing that is not the app: no tests, no maps, no sources', packed.filter((f) => !expected.test(f)).join(', '));
const programs = readdirSync(app, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).filter((f) => /\.exe$/i.test(f));
check(programs.sort().join() === [exe, 'resources/halo-box.exe'].sort().join(), 'two programs: the app and the box helper', programs.join(', '));

console.log('\nWhose work is in it');
const text = (name) => (existsSync(join(app, name)) ? readFileSync(join(app, name), 'utf8') : '');
check(text('LICENSE.txt') === readFileSync('LICENSE', 'utf8'), "Halo's own licence");
check(text('NOTICE.txt') === readFileSync('NOTICE', 'utf8'), 'and the notices of what it took from others');
const npm = text('LICENSES.npm.md');
const unpacked = (f) => extractFile(asar, normalize(f)).toString();
const bundle = packed.filter((f) => /renderer\/assets\/.*\.js$/.test(f)).map(unpacked).join('');
check(['react', 'react-dom', 'react-markdown', 'remark-gfm', 'scheduler', 'micromark'].every((name) => npm.includes(`## ${name} `)) && /Permission is hereby granted/.test(npm), 'the licences of the npm packages in the window', npm.slice(0, 300));
check(bundle.length > 100_000 && !/\/\/ node_modules\//.test(unpacked('dist/main/main.cjs') + unpacked('dist/main/preload.cjs')), 'and none in the main process, which would need theirs too');
check(/Rust/.test(text('LICENSES.rust.html')) && /Apache License/.test(text('LICENSES.rust.html')), "those of Rust's library, which is in the box helper");
const listed = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name).slice(dir.length + 1).replaceAll('\\', '/')).sort();
const shelf = join(app, 'resources', 'skills');
check(existsSync(shelf) && listed(shelf).join() === listed('skills').join() && listed('skills').every((f) => readFileSync(join(shelf, f)).equals(readFileSync(join('skills', f)))), 'the skills as they are here, byte for byte, with the licence of each');
check(text('resources/linux/Dockerfile') !== '' && text('resources/linux/Dockerfile') === readFileSync('linux/Dockerfile', 'utf8'), 'the recipe of the Linux machine, as it is here');
check(text('LICENSE.electron.txt') !== '' && text('LICENSES.chromium.html') !== '', 'those of Electron and Chromium');

console.log('\nThe switches in the program');
const fuses = await getCurrentFuseWire(join(app, exe));
for (const [name, on, why] of [
  ['RunAsNode', true, 'plugins that come through npx are run by it'],
  ['EnableCookieEncryption', true, "the bots' logins are encrypted on disk"],
  ['EnableNodeOptionsEnvironmentVariable', false, 'NODE_OPTIONS cannot load code into it'],
  ['EnableNodeCliInspectArguments', false, 'nor --inspect'],
  ['EnableEmbeddedAsarIntegrityValidation', true, 'the archive is checked'],
  ['OnlyLoadAppFromAsar', true, 'and nothing else is loaded in its place'],
]) check(fuses[FuseV1Options[name]] === (on ? ON : OFF), `${name} is ${on ? 'on' : 'off'}: ${why}`);

const root = mkdtempSync(join(tmpdir(), 'halo-package-'));
const wasStarting = startsWithWindows();
const started = [];
try {
  console.log('\nStarted');
  const data = join(root, 'data');
  mkdirSync(data);
  // Run by the app as npx would be: the switch that allows it is the one that has to stay on.
  const plugin = join(root, 'npx.cjs');
  writeFileSync(plugin, `require('node:fs').writeFileSync(${JSON.stringify(join(root, 'plugin.txt'))}, process.argv.slice(2).join(' ') + ' on node ' + process.versions.node)`);
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ plugins: [{ id: 'p', name: 'P', description: '', category: 'MCP', command: 'npx', args: ['-y', 'a-plugin'], enabled: true }] }));
  const child = start(app, data, { NPX_CLI_JS: plugin, NODE_OPTIONS: `--require ${JSON.stringify(join(root, 'never.cjs'))}` });
  started.push(child);
  const window = await windowOf(data);
  const title = await until(async () => window && (await window.send('Runtime.evaluate', { expression: 'document.querySelector("#root")?.children.length ? document.title : ""' })).result?.value);
  check(title === 'Halo Bot', 'its window draws', title ?? logOf(data));
  const probe = await until(() => /"box\.probe".*/.exec(logOf(data))?.[0]);
  check(/"confined":true/.test(probe ?? ''), 'the helper beside it confines a box', probe);
  const ran = await until(() => existsSync(join(root, 'plugin.txt')) && readFileSync(join(root, 'plugin.txt'), 'utf8'));
  check(/^-y a-plugin on node \d+/.test(ran ?? ''), 'a plugin that comes through npx still runs', ran);
  const secret = 'in-the-clear-4417';
  await window?.send('Network.setCookie', { name: 'halo-check', value: secret, domain: 'halo.example', path: '/', expires: Date.now() / 1000 + 86_400 });
  await window?.send('Browser.close');
  await until(() => child.exitCode !== null);
  const jar = ['Network/Cookies', 'Cookies'].map((f) => join(data, f)).find(existsSync);
  const kept = jar ? readFileSync(jar).toString('latin1') : '';
  check(kept.includes('halo-check') && !kept.includes(secret), 'a login it keeps cannot be read off the disk', `${jar ?? 'no cookie file'}: name ${kept.includes('halo-check')}, value ${kept.includes(secret)}`);

  console.log('\nTampered with');
  const copy = join(root, 'copy');
  cpSync(app, copy, { recursive: true });
  const archive = join(copy, 'resources', 'app.asar');
  const bytes = readFileSync(archive);
  const at = bytes.indexOf('app.start');
  writeFileSync(archive, Buffer.concat([bytes.subarray(0, at), Buffer.from('app.START'), bytes.subarray(at + 9)]));
  const changed = start(copy, join(root, 'changed'));
  started.push(changed);
  await until(() => changed.exitCode !== null || /app\.st/i.test(logOf(join(root, 'changed'))), 10_000);
  check(at > 0 && changed.exitCode !== null && changed.exitCode !== 0 && !logOf(join(root, 'changed')), 'one changed word in its archive, and it does not start', `exit ${changed.exitCode}: ${logOf(join(root, 'changed'))}`);

  stop(changed);
  await wait(500);

  // With the archive put right, a folder that Electron would otherwise have taken before it.
  writeFileSync(archive, bytes);
  mkdirSync(join(copy, 'resources', 'app'));
  writeFileSync(join(copy, 'resources', 'app', 'package.json'), '{"name":"other","main":"main.js"}');
  writeFileSync(join(copy, 'resources', 'app', 'main.js'), `require('node:fs').writeFileSync(${JSON.stringify(join(root, 'other.txt'))}, 'ran'); require('electron').app.quit()`);
  const other = start(copy, join(root, 'other'));
  started.push(other);
  const own = await until(() => existsSync(join(root, 'other.txt')) || /app\.start/.test(logOf(join(root, 'other'))), 10_000);
  check(own && !existsSync(join(root, 'other.txt')), 'a program put beside the archive is not taken for the app', `started ${own}, exit ${other.exitCode}`);
} finally {
  for (const child of started) stop(child);
  if (startsWithWindows() !== wasStarting) {
    execFileSync('reg', wasStarting ? ['add', RUN, '/v', 'com.halo.bot', '/d', wasStarting, '/f'] : ['delete', RUN, '/v', 'com.halo.bot', '/f'], { stdio: 'ignore' });
  }
  await wait(500);
  // Each copy that started confined a probe box, and Windows keeps a profile for it until it is forgotten.
  const helper = join(app, 'resources', 'halo-box.exe');
  for (const name of existsSync(helper) ? readdirSync(root) : []) {
    const probe = join(root, name, 'confinement-probe');
    if (existsSync(probe)) spawnSync(helper, ['--forget', probe], { windowsHide: true });
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\n${failures ? `${failures} check(s) failed.` : 'All checks passed.'}`);
process.exit(failures ? 1 : 0);
