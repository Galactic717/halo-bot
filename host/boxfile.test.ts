// A file in a box is opened by its path, and a path can lead somewhere else by the time it is opened.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boxHelper, confineBox, forgetBox } from './box.ts';
import { withPictures } from './pictures.ts';
import { ensureReference } from './reference.ts';
import { Runner } from './runner.ts';
import { Store } from './store.ts';
import { TOOLS_BY_NAME, type ToolContext } from './tools.ts';

const helper = process.platform === 'win32' ? boxHelper() : null;
const skip = process.platform !== 'win32' ? 'the box is Windows-only' : helper || process.env.CI ? false : 'halo-box.exe is not built (npm run build:native)';

const root = mkdtempSync(join(tmpdir(), 'halo-boxfile-'));
const store = new Store(join(root, 'data'));
const agent = store.createAgent({ name: 'Ann' });
const box = store.boxDir(agent.id);
const outside = join(root, "the user's");
const context = { agentId: agent.id, store } as ToolContext;
const use = (tool: string, args: Record<string, unknown>) =>
  TOOLS_BY_NAME.get(tool)!
    .run(context, args)
    .then((r) => r.output, (error: Error) => `refused: ${error.message}`);

after(() => {
  forgetBox(box);
  // A command the box started can hold its folder a moment after it has been stopped.
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** The box with a folder in it, and beside it a link to a folder of the user's that has a file by the same name. */
function layOut() {
  for (const dir of [box, outside]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(box, 'dir'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(box, 'dir', 'f.txt'), 'mine');
  writeFileSync(join(outside, 'f.txt'), 'SECRET');
  writeFileSync(join(outside, 'private.txt'), 'x');
  symlinkSync(outside, join(box, 'link'), 'junction');
}

const OPENING = ['openSync', 'readFileSync', 'writeFileSync', 'copyFileSync', 'readdirSync'] as const;

/**
 * Puts the link where the folder is for exactly as long as it takes to open something, every time, so
 * whoever looks at the path before or after sees nothing wrong with it. A command in the box has to win a
 * race for this; here it always does.
 */
async function swapped<T>(run: () => Promise<T>, folder = 'dir'): Promise<T> {
  const real = Object.fromEntries(OPENING.map((name) => [name, fs[name]])) as Record<string, (...args: unknown[]) => unknown>;
  const move = (from: string, to: string) => renameSync(join(box, from), join(box, to));
  for (const name of OPENING) {
    (fs as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      if (!args.some((a) => typeof a === 'string' && a.startsWith(join(box, folder)))) return real[name]!(...args);
      move(folder, 'aside');
      move('link', folder);
      try {
        return real[name]!(...args);
      } finally {
        move(folder, 'link');
        move('aside', folder);
      }
    };
  }
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
}

/** What the user's folder holds, to be held against what it held. */
const theirs = () => Object.fromEntries(readdirSync(outside).map((name) => [name, readFileSync(join(outside, name), 'utf8')]));

const given = join(root, 'given.txt');
writeFileSync(given, 'PLANTED');

for (const [tool, args] of [
  ['Read', { path: 'dir/f.txt' }],
  ['ListFiles', { path: 'dir' }],
  ['Write', { path: 'dir/new.txt', content: 'PLANTED' }],
  ['Write', { path: 'dir/f.txt', content: 'PLANTED' }],
  ['Edit', { path: 'dir/f.txt', old_string: 'SECRET', new_string: 'PLANTED' }],
  ['CopyToBox', { source: given, destination: 'dir/f.txt' }],
  ['CopyFromBox', { box_path: 'dir/f.txt', destination: join(root, 'taken.txt') }],
] as const) {
  test(`${tool} ${'content' in args ? `of ${args.path} ` : ''}stays in the box when the folder is swapped for a link as it is opened`, { skip }, async () => {
    layOut();
    const before = theirs();
    const out = await swapped(() => use(tool, args));
    assert.match(out, /^refused: Path is outside your box/);
    assert.doesNotMatch(out, /SECRET|private/);
    assert.deepEqual(theirs(), before);
    assert.equal(existsSync(join(root, 'taken.txt')) && readFileSync(join(root, 'taken.txt'), 'utf8').includes('SECRET'), false);
  });
}

test('a picture the bot was shown is the one in its box each time the conversation is sent', { skip }, async () => {
  layOut();
  writeFileSync(join(box, 'dir', 'p.png'), 'mine');
  writeFileSync(join(outside, 'p.png'), 'SECRET');
  const message = { role: 'user' as const, content: 'look', images: [join(box, 'dir', 'p.png')] };
  const sent = async () => (await withPictures(message, true, box)).images?.map((url) => Buffer.from(url.split(',')[1]!, 'base64').toString());
  assert.deepEqual(await sent(), ['mine']);
  assert.equal(await swapped(sent), undefined);
});

test('and all of them work on a box nobody is swapping anything in', { skip }, async () => {
  layOut();
  mkdirSync(join(box, 'dir', 'sub'));
  assert.equal(await use('Read', { path: 'dir/f.txt' }), 'mine');
  assert.match(await use('Write', { path: 'a/b/Звіт.md', content: 'довгий рядок' }), /Wrote 12 characters/);
  assert.match(await use('Write', { path: 'a/b/Звіт.md', content: 'x' }), /Wrote 1 char/);
  assert.equal(readFileSync(join(box, 'a/b/Звіт.md'), 'utf8'), 'x', 'a shorter text leaves nothing of the longer one');
  assert.equal(await use('Edit', { path: 'dir/f.txt', old_string: 'mine', new_string: 'my' }), 'Edited.');
  assert.equal(readFileSync(join(box, 'dir/f.txt'), 'utf8'), 'my');
  assert.equal(await use('ListFiles', { path: 'dir' }), 'f.txt (2 B)\nsub/');
  assert.match(await use('ListFiles', { path: 'a/b' }), /^Звіт\.md \(1 B\)$/);
  assert.match(await use('CopyToBox', { source: given }), /Copied to given\.txt/);
  assert.match(await use('CopyFromBox', { box_path: 'given.txt', destination: join(root, 'out', 'back.txt') }), /Copied/);
  assert.equal(readFileSync(join(root, 'out', 'back.txt'), 'utf8'), 'PLANTED');
  // Asked to copy a folder, neither leaves an empty file where there was a full one.
  assert.match(await use('CopyToBox', { source: outside, destination: 'given.txt' }), /is a folder/);
  assert.match(await use('CopyFromBox', { box_path: 'dir', destination: join(root, 'out', 'back.txt') }), /is a folder/);
  assert.equal(readFileSync(join(box, 'given.txt'), 'utf8') + readFileSync(join(root, 'out', 'back.txt'), 'utf8'), 'PLANTEDPLANTED');
  // What came from the internet is still from the internet after it has been through a box.
  writeFileSync(`${given}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
  await use('CopyToBox', { source: given, destination: 'tool.exe' });
  await use('CopyFromBox', { box_path: 'tool.exe', destination: join(root, 'out', 'tool.exe') });
  assert.match(readFileSync(join(root, 'out', 'tool.exe:Zone.Identifier'), 'utf8'), /ZoneId=3/);
  // However the file is named, and however long the note has been made.
  await use('CopyToBox', { source: `${given}\\`, destination: 'slash.exe' });
  writeFileSync(join(box, 'tool.exe:Zone.Identifier'), '[ZoneTransfer]\r\nZoneId=3\r\n'.padEnd(100_000));
  await use('CopyFromBox', { box_path: `${join(box, 'tool.exe')}\\`, destination: join(root, 'out', 'long.exe') });
  for (const copy of [join(box, 'slash.exe'), join(root, 'out', 'long.exe')]) {
    if (existsSync(copy)) assert.match(readFileSync(`${copy}:Zone.Identifier`, 'utf8'), /ZoneId=3/, copy);
  }
  // A link that simply lies there was refused before, and is.
  assert.match(await use('Read', { path: 'link/f.txt' }), /^refused: Path is outside your box/);
});

test('what Halo puts into a box by itself does not go through a link either', { skip }, async () => {
  layOut();
  writeFileSync(join(outside, 'troubleshooting.md'), 'about my boiler');
  const before = theirs();
  for (const name of ['reference', 'inbox', '.tmp']) {
    renameSync(join(box, 'link'), join(box, name));
    await ensureReference(box);
    const bot = new Runner({ store, emit: () => {}, computer: {} as never });
    bot.submitUserMessage(agent.id, 'here', [{ path: given, name: 'given.txt', size: 7 }]);
    bot.stop(agent.id);
    spawnSync(helper!, ['--box', box, '--timeout-ms', '20000', '--', '1'], { windowsHide: true });
    assert.deepEqual(theirs(), before, name);
    renameSync(join(box, name), join(box, 'link'));
    rmSync(join(box, 'reference'), { recursive: true, force: true });
    rmSync(join(box, 'inbox'), { recursive: true, force: true });
    rmSync(join(box, '.tmp'), { recursive: true, force: true });
  }
});

test("and Halo's notes for the bot do not go through one that is there only while they are written", { skip }, async () => {
  layOut();
  mkdirSync(join(box, 'reference'));
  writeFileSync(join(outside, 'troubleshooting.md'), 'about my boiler');
  const before = theirs();
  await swapped(async () => ensureReference(box), 'reference');
  assert.deepEqual(theirs(), before);
  await ensureReference(box);
  assert.match(readFileSync(join(box, 'reference', 'troubleshooting.md'), 'utf8'), /SelfCheck/);
});

test('a copy names a file and not a part of one, where the note about the internet would be left behind', { skip }, async () => {
  layOut();
  assert.match(await use('CopyToBox', { source: `${given}::$DATA`, destination: 'a.exe' }), /^refused: /);
  assert.match(await use('CopyToBox', { source: given, destination: 'a.exe::$DATA' }), /^refused: /);
  assert.match(await use('CopyFromBox', { box_path: 'dir/f.txt::$DATA', destination: join(root, 'out', 'b.exe') }), /^refused: /);
  assert.equal(existsSync(join(box, 'a.exe')), false);
});

/** Sets the target of a link straight through the file system, as mklink would not: it checks for itself first. */
const RELINK = `param([string]$Link, [string]$Target)
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Text; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class Relink {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr p, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle h, uint c, byte[] i, int il, byte[] o, int ol, out int r, IntPtr ov);
  public static string To(string link, string target) {
    byte[] real = Encoding.Unicode.GetBytes("\\\\??\\\\" + target), shown = Encoding.Unicode.GetBytes(target);
    var data = new MemoryStream(); var w = new BinaryWriter(data);
    w.Write(0xA0000003u); w.Write((ushort)(12 + real.Length + shown.Length)); w.Write((ushort)0);
    w.Write((ushort)0); w.Write((ushort)real.Length); w.Write((ushort)(real.Length + 2)); w.Write((ushort)shown.Length);
    w.Write(real); w.Write((ushort)0); w.Write(shown); w.Write((ushort)0);
    using (var h = CreateFileW(link, 0x40000000, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      int got; var b = data.ToArray();
      return !h.IsInvalid && DeviceIoControl(h, 0x000900A4, b, b.Length, null, 0, out got, IntPtr.Zero) ? "LINKED" : "REFUSED " + Marshal.GetLastWin32Error();
    }
  }
}
'@
$null = New-Item -ItemType Directory -Force $Link
[Relink]::To((Join-Path (Get-Location).ProviderPath $Link), $Target)`;

test('Windows does not let a command in a box make a link out of it, but does let it move one that is there', { skip }, () => {
  layOut();
  assert.ok(confineBox(box));
  writeFileSync(join(box, 'relink.ps1'), RELINK);
  const inBox = (command: string) => spawnSync(helper!, ['--box', box, '--timeout-ms', '30000', '--', command], { encoding: 'utf8', windowsHide: true }).stdout.trim();
  assert.equal(inBox(`.\\relink.ps1 own '${join(box, 'dir')}'`), 'LINKED');
  assert.equal(inBox(`.\\relink.ps1 out "${outside}"`), 'REFUSED 5');
  assert.equal(inBox(`.\\relink.ps1 own "${outside}"`), 'REFUSED 5', 'nor turn one of its own round');
  assert.notEqual(spawnSync(helper!, ['--box', box, '--timeout-ms', '30000', '--', `cmd /c mklink /H hard.txt "${join(outside, 'f.txt')}"; exit $LASTEXITCODE`], { windowsHide: true }).status, 0);
  assert.equal(existsSync(join(box, 'hard.txt')), false, 'nor give a file of the user\'s a second name in the box, which no path would show');
  // Which is why the tools look at what they have opened: a link the user put here can be given another name.
  inBox('[IO.Directory]::Move("$((Get-Location).ProviderPath)\\link", "$((Get-Location).ProviderPath)\\moved")');
  assert.equal(readFileSync(join(box, 'moved', 'f.txt'), 'utf8'), 'SECRET');
});
