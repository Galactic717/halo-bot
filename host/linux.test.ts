// The Linux machine: what it is started with, when a bot has it, and, where there is one, that it holds.
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boxProgramsLine } from './box.ts';
import { botOn } from './fixtures/scripted.ts';
import { buildLinux, findLinux, linuxArgs, linuxImage, removeLinux, runLinux, setLinuxState, stopLinux, useForTests } from './linux.ts';
import { summarize } from './policy.ts';

const none = { ready: false, possible: false, detail: 'none' };
const offered = async () => {
  const bot = await botOn([{ text: 'ok' }]);
  try {
    await bot.say('hello');
    const [request] = bot.model.requests;
    return { tools: ((request as { tools?: { function: { name: string } }[] }).tools ?? []).map((t) => t.function.name), prompt: request!.messages[0]!.content };
  } finally {
    bot.close();
  }
};

test('a command gets a machine of its own with no network, no rights, a limit on each thing, and the box alone', () => {
  const given = (cwd: string) => linuxArgs('halo-x', 'C:\\data\\agents\\a\\box', cwd, '-e "$HOME"; ls', 'halo-linux:abc');
  // Whole, so that anything added to it has to be added here too.
  const args = (workdir: string) => [
    'run', '--rm', '--name', 'halo-x', '--network', 'none', '--cap-drop', 'ALL', '--user', '1000:1000', '--memory', '4g', '--cpus', '4', '--ulimit', 'nproc=2048', '--tmpfs', '/tmp:size=1g',
    '--pull', 'never', '--volume', 'C:\\data\\agents\\a\\box:/box', '--workdir', workdir, 'halo-linux:abc', 'bash', '-c', '--', '-e "$HOME"; ls',
  ];
  assert.deepEqual(given('C:\\data\\agents\\a\\box'), args('/box'));
  assert.deepEqual(given('C:\\data\\agents\\a\\box\\sub dir\\deep'), args('/box/sub dir/deep'));
});

/** WSL's tool as far as Halo uses it, which can be old, refuse, and be slow to have a machine there. */
const FAKE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const [dir, ...args] = process.argv.slice(2); const at = (f) => dir + '/' + f; const read = (f) => (existsSync(at(f)) ? readFileSync(at(f), 'utf8') : '');
appendFileSync(at('calls'), args.join(' ') + '\\n');
if (args[0] === '--version') console.log('wslc ' + (read('version') || '3.0.5.0'));
else if (args[1] === 'ls') process.stdout.write(read('images'));
else if (args[1] === 'rm') { if (read('keeps')) { console.error('image is in use'); process.exit(1); } writeFileSync(at('images'), read('images').split('\\n').filter((l) => !l.includes(args[2].split(':')[1] + '"')).join('\\n')); }
else if (args[0] === 'build') { process.stdout.write('#1 first li'); setTimeout(() => { process.stdout.write('ne\\n#2 second\\n'); if (read('broken')) process.exit(1); appendFileSync(at('images'), JSON.stringify({ Repository: 'halo-linux', Tag: args[2].split(':')[1] }) + '\\n'); }, 60); }
else if (args[0] === 'kill') { const n = Number(read('late') || 0); if (n > 0) { writeFileSync(at('late'), String(n - 1)); console.error('no such container'); process.exit(1); } writeFileSync(at('killed'), '1'); }
else if (args[0] === 'run') { console.error('wsl: Your kernel does not support swap limit capabilities or the cgroup is not mounted. Memory limited without swap.'); console.log('in ' + args[args.indexOf('--volume') + 1]); if (args.at(-1) !== 'hang') process.exit(args.at(-1) === 'fail' ? 7 : 0); setInterval(() => existsSync(at('killed')) && process.exit(0), 20); }
`;
async function withFake(work: (f: { dir: string; set: (file: string, text: string) => void; calls: () => string[]; own: string }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'halo-linux-'));
  writeFileSync(join(dir, 'wslc.mjs'), FAKE);
  writeFileSync(join(dir, 'Dockerfile'), 'FROM a\n');
  const own = linuxImage(dir);
  useForTests([process.execPath, join(dir, 'wslc.mjs'), dir]);
  const set = (file: string, text: string) => writeFileSync(join(dir, file), text);
  try {
    await work({ dir, set, own, calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : []) });
  } finally {
    useForTests(null);
    setLinuxState(none);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}
const line = (name: string) => `${JSON.stringify({ Size: '2GB', Tag: name.split(':')[1], Repository: name.split(':')[0] })}\n`;

test('the machine is there when its image is, on a WSL that is new enough', () =>
  withFake(async ({ dir, set, own }) => {
    assert.deepEqual(await findLinux(dir), { ready: false, possible: true, detail: 'not set up yet' });
    set('images', line('debian:stable') + line(`${own}-dev`) + line(`my-${own}`));
    assert.equal((await findLinux(dir)).ready, false, 'another by nearly the same name is another');
    set('images', line(own));
    assert.deepEqual(await findLinux(dir), { ready: true, possible: true, detail: own });
    for (const [version, good] of [['2.9.3.0', false], ['3.0.2.0', false], ['3.0.3.0', true], ['3.1.0.0', true], ['10.0.0.0', true], ['what?', false]] as const) {
      set('version', version);
      assert.equal((await findLinux(dir)).possible, good, version);
    }
  }));

test('set up, it takes the place of the one before and of nothing else; a build that fails says why', () =>
  withFake(async ({ dir, set, own, calls }) => {
    set('images', line('halo-linux:000000000000') + line('debian:stable') + line('halo-linux:latest'));
    const lines: string[] = [];
    assert.equal((await buildLinux(dir, (l) => lines.push(l))).ready, true);
    assert.deepEqual(lines, ['#1 first line', '#2 second'], 'whole lines, however they come');
    assert.deepEqual(calls().filter((c) => c.startsWith('image rm')), ['image rm halo-linux:000000000000']);
    set('keeps', 'yes');
    assert.match((await removeLinux(dir)).detail, /could not be removed: image is in use/);
    rmSync(join(dir, 'keeps'));
    assert.deepEqual(await removeLinux(dir), { ready: false, possible: true, detail: 'not set up yet' });
    assert.ok(readFileSync(join(dir, 'images'), 'utf8').includes('"latest"'), own);
    set('broken', 'yes');
    assert.match((await buildLinux(dir, () => {})).detail, /^the build failed: .*#2 second/);
  }));

test('a command that is stopped is ended for good, also when its machine is not up yet', () =>
  withFake(async ({ dir, set, own, calls }) => {
    set('images', line(own));
    await findLinux(dir);
    const box = join(dir, 'box');
    const live = new AbortController().signal;
    const fine = await runLinux('fine', box, box, live, 30_000);
    assert.equal(fine.code, 0);
    assert.doesNotMatch(fine.out, /swap limit/);
    assert.ok(!fine.out.includes(dir), `the folder is not named as it is: ${fine.out}`);
    assert.equal((await runLinux('fail', box, box, live, 30_000)).code, 7);

    const kills = () => calls().filter((c) => c.startsWith('kill halo-')).length;
    set('late', '2');
    const stop = new AbortController();
    const stopped = runLinux('hang', box, box, stop.signal, 30_000);
    stop.abort();
    assert.equal((await stopped).code, -1, 'though the program itself ended well');
    assert.ok(kills() >= 3, 'asked until it had happened');

    rmSync(join(dir, 'killed'));
    const late = await runLinux('hang', box, box, live, 5);
    assert.match(late.out, /timed out after 1000ms/, 'no shorter than a machine takes to start');

    rmSync(join(dir, 'killed'));
    const other = runLinux('hang', box, box, live, 30_000);
    await stopLinux(join(dir, 'another box'));
    assert.ok(!existsSync(join(dir, 'killed')));
    await stopLinux(box);
    assert.equal((await other).code, -1);
  }));

test('a bot has the tool, and hears of it, only where there is a machine', async () => {
  setLinuxState(none);
  const without = await offered();
  assert.ok(without.tools.includes('Shell') && !without.tools.includes('Linux'), without.tools.join(' '));
  assert.doesNotMatch(without.prompt, /Linux/);
  setLinuxState({ ready: true, possible: true, detail: 'test' });
  try {
    const having = await offered();
    assert.ok(having.tools.includes('Linux'), having.tools.join(' '));
    assert.match(having.prompt, /Linux is a second shell: bash/);
    assert.match(boxProgramsLine([], 'that is what Linux is for'), /There is no python, no node, no git in it: that is what Linux is for\./);
  } finally {
    setLinuxState(none);
  }
  assert.match((await runLinux('true', 'C:\\x', 'C:\\x', new AbortController().signal, 1000)).out, /There is no Linux machine here/);
});

test('what runs there is on the card in its own words, and is not said to reach outside', () => {
  const action = summarize('Linux', { command: 'cat /etc/passwd ../../x' }, 'C:\\data\\box');
  assert.match(action.summary, /on its Linux machine/);
  assert.equal(action.detail, 'cat /etc/passwd ../../x');
  assert.notEqual(action.outsideBox, true);
});

test('a changed recipe is another image', () => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-linux-'));
  try {
    writeFileSync(join(dir, 'Dockerfile'), 'FROM a\nRUN b\n');
    const first = linuxImage(dir);
    writeFileSync(join(dir, 'Dockerfile'), 'FROM a\r\nRUN b\r\n');
    assert.equal(linuxImage(dir), first, 'line endings are not a change');
    writeFileSync(join(dir, 'Dockerfile'), 'FROM a\nRUN c\n');
    assert.notEqual(linuxImage(dir), first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(readFileSync('linux/Dockerfile', 'utf8'), /^FROM \S+@sha256:[0-9a-f]{64}$/m, 'what it starts from is held to its hash');
});

test('on a real machine: the box and nothing else, no way out, nothing left behind', async (t) => {
  if (!(await findLinux('linux')).ready) return t.skip('no Linux machine on this computer');
  const root = mkdtempSync(join(tmpdir(), 'halo-linux-'));
  const box = join(root, 'box');
  mkdirSync(join(box, 'sub dir'), { recursive: true });
  writeFileSync(join(root, 'secret.txt'), 'secret');
  writeFileSync(join(box, 'in.txt'), 'з Windows');
  const run = (command: string, cwd = box, ms = 60_000, signal = new AbortController().signal) => runLinux(command, box, cwd, signal, ms);
  try {
    const seen = await run('cat in.txt; echo; echo "з Linux" > out.txt; pwd; id -u; ls /mnt; ls /box/..; ls /sys/class/net; grep CapEff /proc/self/status; grep -cE "virtiofs|9p|drvfs" /proc/mounts', join(box, 'sub dir').replace(/\\sub dir$/, ''));
    assert.equal(seen.code, 0, seen.out);
    assert.match(seen.out, /^з Windows\n\/box\n1000\n/);
    assert.match(seen.out, /\nlo\n/);
    assert.doesNotMatch(seen.out, /eth0|secret/);
    assert.match(seen.out, /CapEff:\s+0{16}/);
    assert.match(seen.out, /\n1\n$/, 'one folder of this computer is there, the box');
    assert.equal(readFileSync(join(box, 'out.txt'), 'utf8'), 'з Linux\n');
    assert.match((await run('pwd', join(box, 'sub dir'))).out, /^\/box\/sub dir\n$/);

    assert.notEqual((await run('curl -sS -m 3 http://1.1.1.1 || curl -sS -m 3 http://host.wslc.internal')).code, 0);
    await run('touch /tmp/left; ln -s ../secret.txt up');
    assert.notEqual((await run('cat up || ls /tmp/left')).code, 0, 'a link leads nowhere, and the last machine is gone');
    assert.ok(existsSync(join(root, 'secret.txt')));

    const failed = await run('echo to stderr >&2; exit 7');
    assert.deepEqual(failed, { code: 7, out: 'to stderr\n' }, 'and nothing of the tool\'s own in between');

    const slow = await run('echo begun; sleep 60', box, 3000);
    assert.match(slow.out, /begun[\s\S]*timed out after 3000ms/);
    const full = await run('head -c 1500000000 /dev/zero > /tmp/big; echo "rc $?"; find / -xdev -perm /6000 -type f 2>/dev/null | wc -l');
    assert.match(full.out, /No space left[\s\S]*rc 1\n0\n$/, 'what it puts aside has an end, and no program there gives more rights');
    const stop = new AbortController();
    const before = Date.now();
    const stopped = run('sleep 60; echo late > late.txt', box, 60_000, stop.signal);
    setTimeout(() => stop.abort(), 1500);
    assert.notEqual((await stopped).code, 0);
    assert.ok(Date.now() - before < 15_000 && !existsSync(join(box, 'late.txt')));
    const early = new AbortController();
    const never = run('echo late > late.txt; sleep 30', box, 60_000, early.signal);
    setTimeout(() => early.abort(), 30);
    await never;
    const up = execFileSync('C:\\Program Files\\WSL\\wslc.exe', ['list', '-a'], { encoding: 'utf8', env: { ...process.env, WSL_UTF8: '1' } });
    assert.doesNotMatch(up, /halo-[0-9a-f]{8}-/, 'nothing is left running');
  } finally {
    setLinuxState(none);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
