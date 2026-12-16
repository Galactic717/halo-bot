import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boxHelper, confineBox, confinementProblem, forgetBox, helperPath, verifyConfinement } from './box.ts';
import { botOn } from './fixtures/scripted.ts';
import { runShell } from './tools.ts';

/**
 * The box, asserted against the real kernel rather than described.
 *
 * These run the built `halo-box.exe`. On a developer machine without a Rust toolchain they skip; in
 * CI the helper is built first, so a missing one is a failure rather than a quiet pass.
 */
const helper = process.platform === 'win32' ? boxHelper() : null;
const skip =
  process.platform !== 'win32'
    ? 'the box is Windows-only'
    : helper || process.env.CI
      ? false
      : 'halo-box.exe is not built (npm run build:native)';

/** Runs one PowerShell command inside a box and returns what it printed. */
function inBox(box: string, command: string, extra: string[] = []): string {
  const result = spawnSync(helper!, ['--box', box, '--cwd', box, ...extra, '--timeout-ms', '20000', '--', command], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
}

const made: string[] = [];

/** Makes a box the way the app does: the folder, then the label and grants the helper needs. */
function newBox(): string {
  const box = mkdtempSync(join(tmpdir(), 'halo-box-'));
  assert.ok(confineBox(box));
  made.push(box);
  return box;
}

// Every box used here got an AppContainer profile; leaving them would pile up one per test run.
after(() => {
  for (const box of made) forgetBox(box);
});

test('the box helper is built', { skip }, () => {
  assert.ok(helper, 'CI must build native/halo-box before the tests run');
});

test('a box command cannot write outside its box', { skip }, async () => {
  const box = newBox();
  const verdict = await verifyConfinement(box);
  assert.equal(verdict.confined, true, verdict.detail);
});

test('a box without its helper is reported, so its commands are refused rather than run unconfined', { skip: process.platform !== 'win32' }, () => {
  const box = mkdtempSync(join(tmpdir(), 'halo-box-'));
  assert.match(confinementProblem(box, undefined, null) ?? '', /helper .* missing/);
});

test('an installed app takes its helper from beside itself and from nowhere else', () => {
  const resources = mkdtempSync(join(tmpdir(), 'halo-resources-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'halo-cwd-'));
  for (const dir of ['build', join('native', 'halo-box', 'target', 'release')]) {
    mkdirSync(join(elsewhere, dir), { recursive: true });
    writeFileSync(join(elsewhere, dir, 'halo-box.exe'), 'not the helper');
  }
  const was = process.cwd();
  process.chdir(elsewhere);
  try {
    // Started from a folder that has a program by that name in it, with its own missing: no helper, no commands.
    assert.equal(helperPath(resources, true), null);
    writeFileSync(join(resources, 'halo-box.exe'), 'the helper');
    assert.equal(helperPath(resources, true), join(resources, 'halo-box.exe'));
    Object.assign(process, { resourcesPath: join(resources, 'empty') });
    assert.equal(helperPath(), null, 'and whoever asks without saying where is asking about this app');
    Reflect.deleteProperty(process, 'resourcesPath');
    assert.equal(helperPath(undefined, false), join(process.cwd(), 'build', 'halo-box.exe'), 'the source tree still finds what it built');
  } finally {
    process.chdir(was);
  }
});

test('a box command can still write inside its own box', { skip }, () => {
  const box = newBox();
  const out = inBox(box, "Set-Content -Path inside.txt -Value ok; Get-Content inside.txt");
  assert.equal(out, 'ok');
});

/** Runs a PowerShell script from a file in the box, which sidesteps quoting it through argv. */
function inBoxScript(box: string, script: string): string {
  writeFileSync(join(box, 'probe.ps1'), script);
  return inBox(box, '& .\\probe.ps1');
}

test("a box command gets a scratch folder it can write, and it is not the user's", { skip }, () => {
  const box = newBox();
  // Windows hands an app container a temp folder of its own; whatever it is, it must be writable
  // and it must not be the user's %TEMP%, which the container has no business reading.
  const out = inBox(box, '[IO.Path]::GetTempFileName()');
  assert.ok(existsSync(out), `could not create a temp file: ${out}`);
  assert.equal(realpathSync.native(out).toLowerCase().startsWith(realpathSync.native(tmpdir()).toLowerCase() + '\\'), false, out);
});

test("a box command cannot see the windows on the user's desktop", { skip }, () => {
  const box = newBox();
  const out = inBoxScript(
    box,
    [
      `Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr FindWindow(string c, string w);'`,
      `[W.U]::FindWindow("Shell_TrayWnd", $null)`,
    ].join('\n'),
  );
  // The taskbar lives on the user's desktop; from the box's own desktop there is nothing to find.
  assert.equal(out, '0');
});

test('the shell a bot actually gets runs a command in its box', { skip, timeout: 120_000 }, async () => {
  const box = newBox();
  const started = Date.now();
  const result = await runShell('Write-Output hello', box, new AbortController().signal, 100_000, { dir: box });
  const took = Date.now() - started;
  assert.equal(result.out.trim(), 'hello', `exit ${result.code} after ${took}ms: ${result.out.slice(0, 300)}`);
  // A box command that takes this long is a start-up cost every tool call pays.
  assert.ok(took < 10_000, `the box shell took ${took}ms to say hello`);
});


test("a bot cannot write into another bot's box", { skip }, () => {
  const mine = newBox();
  const theirs = newBox();
  inBox(theirs, 'Write-Output ready'); // their box exists and has been used
  const out = inBox(mine, `try { Set-Content -Path '${join(theirs, 'planted.txt')}' -Value x -ErrorAction Stop; 'WROTE' } catch { 'BLOCKED' }`);
  assert.equal(out, 'BLOCKED');
  assert.equal(existsSync(join(theirs, 'planted.txt')), false);
});

test("a bot cannot read another bot's box", { skip }, () => {
  const mine = newBox();
  const theirs = newBox();
  inBox(theirs, "Set-Content -Path notes.txt -Value 'their secret'");
  const out = inBox(mine, `try { Get-Content -Path '${join(theirs, 'notes.txt')}' -ErrorAction Stop } catch { 'BLOCKED' }`);
  assert.equal(out, 'BLOCKED');
});

test("a bot cannot read the user's own files", { skip }, () => {
  const box = newBox();
  // An ordinary folder in the user's profile, as their documents or ~/.ssh would be.
  const home = mkdtempSync(join(tmpdir(), 'halo-user-'));
  writeFileSync(join(home, 'id_ed25519'), 'PRIVATE KEY');
  const out = inBox(box, `try { Get-Content -Path '${join(home, 'id_ed25519')}' -ErrorAction Stop } catch { 'BLOCKED' }`);
  assert.equal(out, 'BLOCKED');
});

/** Reads whatever files this process holds open, its own or handed to it, by trying every handle there can be. */
const READ_OPEN_FILES = `
Add-Type -Namespace W -Name H -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint GetFileType(System.IntPtr h); [DllImport("kernel32.dll")] public static extern bool ReadFile(System.IntPtr h, byte[] b, int n, out int got, System.IntPtr o);'
for ($h = 4; $h -lt 4096; $h += 4) {
  if ([W.H]::GetFileType([IntPtr]$h) -ne 1) { continue }
  $b = New-Object byte[] 64; $got = 0
  if ([W.H]::ReadFile([IntPtr]$h, $b, 64, [ref]$got, [IntPtr]::Zero) -and $got) { [Text.Encoding]::ASCII.GetString($b, 0, $got) -replace '[^ -~]' }
}
'done'`;

test('a box command is handed its three streams and no other handle of Halo\'s', { skip }, () => {
  const box = newBox();
  const theirs = join(mkdtempSync(join(tmpdir(), 'halo-user-')), 'open.txt');
  writeFileSync(theirs, 'HELD OPEN BY HALO');
  writeFileSync(join(box, 'probe.ps1'), READ_OPEN_FILES);
  const fd = openSync(theirs, 'r');
  try {
    // Opened by Halo and inheritable, as any file or socket of the app may be when a command starts.
    const result = spawnSync(helper!, ['--box', box, '--timeout-ms', '20000', '--', '& .\\probe.ps1'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', fd] });
    assert.match(result.stdout, /done/, result.stderr);
    assert.doesNotMatch(result.stdout, /HELD OPEN/);
  } finally {
    closeSync(fd);
  }
});

test('a box command runs with one file for both outputs, and with its outputs thrown away', { skip }, () => {
  const box = newBox();
  const log = join(mkdtempSync(join(tmpdir(), 'halo-user-')), 'both.txt');
  const fd = openSync(log, 'w');
  const run = (stdio: ('ignore' | number)[]) => spawnSync(helper!, ['--box', box, '--timeout-ms', '20000', '--', '"out"; [Console]::Error.WriteLine("err"); exit 3'], { windowsHide: true, stdio });
  try {
    assert.equal(run(['ignore', fd, fd]).status, 3);
    assert.equal(run(['ignore', 'ignore', 'ignore']).status, 3);
  } finally {
    closeSync(fd);
  }
  assert.match(readFileSync(log, 'utf8'), /out[\s\S]*err/);
});

const probeNet = "try { $null = (New-Object Net.WebClient).DownloadString('http://example.com'); 'ONLINE' } catch { 'OFFLINE' }";

test('a box has no network unless the bot is given it', { skip, timeout: 60_000 }, async (t) => {
  const online = await fetch('http://example.com', { signal: AbortSignal.timeout(10_000) }).then(
    () => true,
    () => false,
  );
  if (!online) return t.skip('this machine is offline, so there is nothing to withhold');
  const box = newBox();
  assert.equal(inBox(box, probeNet), 'OFFLINE');
  assert.equal(inBox(box, probeNet, ['--network']), 'ONLINE');
});

test("a deleted bot's container goes with it", { skip }, () => {
  const box = newBox();
  // Asked of the box itself: counting the containers of the whole machine also counts the neighbours'.
  const own = inBox(box, '$env:LOCALAPPDATA').replace(/\\AC$/, '');
  assert.match(own, /\\Packages\\halo\.box\.[0-9a-f]+$/i);
  assert.equal(existsSync(own), true);
  forgetBox(box);
  assert.equal(existsSync(own), false);
});

/** A box nested the way the app nests one, under folders the container may not look at. */
function nestedBox(): string {
  const box = join(mkdtempSync(join(tmpdir(), 'halo-nest-')), 'agents', 'bot', 'box');
  mkdirSync(box, { recursive: true });
  assert.ok(confineBox(box));
  made.push(box);
  return box;
}

test('double quotes in a box command reach PowerShell intact', { skip }, () => {
  const box = nestedBox();
  // Appended raw to the command line, powershell.exe split these off and ran `Write-Output two words`.
  const out = inBox(box, 'Write-Output "two words"; $s = \'{"name":"Olena"}\' | ConvertFrom-Json; $s.name; "{0}-{1}" -f 1, 2');
  assert.match(out, /^two words\r?\nOlena\r?\n1-2$/, out);
});

test('a box writes UTF-8 and culture-neutral data, and prints UTF-8', { skip }, () => {
  const box = nestedBox();
  // Windows PowerShell 5.1 would write UTF-16 for >, the ANSI code page for Set-Content, a #TYPE line
  // on Export-Csv, the user's decimal comma inside a CSV, and OEM bytes on stdout.
  const out = inBox(box, '"Андрій" > a.txt; Set-Content b.txt "Марта"; [pscustomobject]@{total=9.5} | Export-Csv c.csv; Write-Output "Богдан"');
  assert.match(out, /^Богдан$/, out);
  const text = (name: string) => readFileSync(join(box, name), 'utf8').replace(/^\uFEFF/, '');
  assert.match(text('a.txt'), /^Андрій\r?\n$/);
  assert.match(text('b.txt'), /^Марта\r?\n$/);
  assert.equal(text('c.csv').replace(/\r\n/g, '\n'), '"total"\n"9.5"\n');
});

test('a bot can rename, move and delete files in its own box, the host\'s and its own', { skip }, () => {
  const box = nestedBox();
  writeFileSync(join(box, 'a.log'), 'a');
  writeFileSync(join(box, 'b.log'), 'b');
  writeFileSync(join(box, 'keep.txt'), 'k');
  // Through the Box: drive the provider walked the folders above the box to fix up casing, and the
  // container may not see those, so all three failed with "Access is denied" while writes worked.
  const out = inBox(box, 'New-Item -ItemType Directory logs | Out-Null; Move-Item *.log logs; Rename-Item keep.txt kept.txt; New-Item -ItemType File tmp.txt | Out-Null; rm tmp.txt; Get-ChildItem -Recurse -Name');
  assert.doesNotMatch(out, /denied/i, out);
  assert.deepEqual(readdirSync(box).filter((n) => !n.startsWith('.')).sort(), ['kept.txt', 'logs']);
  assert.deepEqual(readdirSync(join(box, 'logs')).sort(), ['a.log', 'b.log']);
});

const SOURCE = 'ім’я,місто\nОлена,Київ\nАндрій,Львів\n';
const ROUND_TRIP =
  "$l = Get-Content a.csv; $l | Set-Content b.csv; (Import-Csv a.csv)[1].'місто' | Add-Content b.csv; (Get-Content wide.txt) + '!' | Add-Content b.csv; " +
  "$env:HALO_T = 'ok'; Get-Content env:HALO_T; (Select-String -Path a.csv -Pattern 'Львів').Line";

function encodingFolder(dir: string): string {
  writeFileSync(join(dir, 'a.csv'), SOURCE);
  writeFileSync(join(dir, 'wide.txt'), Buffer.from('﻿Їжак', 'utf16le'));
  return dir;
}

/** Reading in one encoding and writing in the other turned every list in Ukrainian into nonsense, for good. */
function survived(dir: string, out: string) {
  assert.equal(readFileSync(join(dir, 'b.csv'), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), `${SOURCE}Львів\nЇжак!\n`);
  assert.match(out, /ok\s+Андрій,Львів/);
}

test('text that is not Latin survives being read and written by a command in the box', { skip }, () => {
  const box = encodingFolder(newBox());
  survived(box, inBox(box, ROUND_TRIP));
});

test('and by one on the user\'s computer', { skip: process.platform !== 'win32' }, async () => {
  const dir = encodingFolder(mkdtempSync(join(tmpdir(), 'halo-enc-')));
  survived(dir, (await runShell(ROUND_TRIP, dir, new AbortController().signal)).out);
});

test('a long line comes back as one line', { skip }, async () => {
  const box = newBox();
  writeFileSync(join(box, 'server.log'), `10:07:11 WARN order 7391 rejected ${'and more '.repeat(20)}end\n`);
  const { out } = await runShell('Select-String -Path server.log -Pattern 7391; Get-ChildItem', box, new AbortController().signal, 20_000, { dir: box });
  // It used to be cut at 120 characters: "10:07" on one line and ":11 WARN" on the next.
  assert.match(out, /server\.log:1:10:07:11 WARN order 7391 rejected .* end/);
  assert.doesNotMatch(out, /[ \t]{20,}\r?\n/, 'and a table is not padded out to the width of the window');
});

test('a file a command made is on its card, so it can be opened from the chat', { skip }, async () => {
  const bot = await botOn([{ calls: [{ name: 'Shell', args: { command: "'a,b' | Set-Content totals.csv" } }] }, { text: 'Done.' }]);
  const box = bot.store.boxDir(bot.agent.id);
  made.push(box);
  try {
    writeFileSync(join(box, 'old.csv'), 'x');
    await bot.say('Write the totals.');
    assert.deepEqual(bot.store.transcript(bot.agent.id).flatMap((m) => m.toolCalls ?? []).map((c) => c.files), [['totals.csv']]);
  } finally {
    bot.close();
  }
});
