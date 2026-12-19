// The Linux machine: what it is started with, when a bot has it, and, where there is one, that it holds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botOn } from './fixtures/scripted.ts';
import { findLinux, linuxArgs, linuxImage, runLinux, setLinuxState } from './linux.ts';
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
  const args = linuxArgs('halo-x', 'C:\\data\\agents\\a\\box', 'C:\\data\\agents\\a\\box\\sub dir\\deep', 'echo "$HOME"; ls', 'halo-linux:abc');
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.ok(args.includes('--rm'));
  assert.equal(value('--network'), 'none');
  assert.equal(value('--cap-drop'), 'ALL');
  assert.equal(value('--user'), '1000:1000');
  assert.ok(value('--memory') && value('--cpus') && value('--ulimit')?.startsWith('nproc='));
  assert.equal(value('--pull'), 'never', 'nothing is fetched on a bot\'s word');
  assert.deepEqual(args.filter((a, i) => ['--volume', '-v', '--mount'].includes(args[i - 1]!)), ['C:\\data\\agents\\a\\box:/box']);
  assert.equal(value('--workdir'), '/box/sub dir/deep');
  assert.ok(!args.some((a) => /^(?:--gpus|-p|-P|--publish|--publish-all|--cap-add|-e|--env)$/.test(a)), args.join(' '));
  // The command is one argument, whatever is in it.
  assert.deepEqual(args.slice(-4), ['halo-linux:abc', 'bash', '-c', 'echo "$HOME"; ls']);
});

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
    assert.doesNotMatch(having.prompt, /write PowerShell instead/);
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
    const stop = new AbortController();
    const before = Date.now();
    const stopped = run('sleep 60; echo late > late.txt', box, 60_000, stop.signal);
    setTimeout(() => stop.abort(), 1500);
    assert.notEqual((await stopped).code, 0);
    assert.ok(Date.now() - before < 15_000 && !existsSync(join(box, 'late.txt')));
  } finally {
    setLinuxState(none);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
