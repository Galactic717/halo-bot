// Whose computer this is, as far as the model can tell from a whole turn of work. It goes to somebody else's server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { boxHelper } from './box.ts';
import { initLog, log, logDir, recentLog } from './log.ts';
import { unnamed } from './policy.ts';
import { botOn } from './fixtures/scripted.ts';

const NAME = 'Zoryana-Testova';

test(`a turn with pictures, a self-check, commands and refusals never tells the model the account is ${NAME}`, { timeout: 120_000 }, async () => {
  const was = { USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP, TMP: process.env.TMP };
  const top = mkdtempSync(join(tmpdir(), 'halo-account-'));
  const home = join(top, 'Users', NAME);
  const temp = join(home, 'AppData', 'Local', 'Temp');
  mkdirSync(temp, { recursive: true });
  Object.assign(process.env, { USERPROFILE: home, TEMP: temp, TMP: temp });
  writeFileSync(join(home, 'given.txt'), 'from the user');
  const images = createServer((_req, res) => res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('a picture').toString('base64') }] })));
  await new Promise<void>((resolve) => images.listen(0, '127.0.0.1', resolve));
  const shell = boxHelper() ? [{ calls: [{ name: 'Shell', args: { command: "Get-ChildItem; (Get-Location).ProviderPath; Get-Content nothing-here.txt" } }, { name: 'Shell', args: { command: '$PWD.ProviderPath', background: true } }] }] : [];
  const bot = await botOn(
    [
      { calls: [{ name: 'Screenshot', args: {} }, { name: 'GenerateImage', args: { prompt: 'a lamp' } }, { name: 'SelfCheck', args: {} }] },
      ...shell,
      {
        calls: [
          { name: 'Read', args: { path: 'nothing-here.txt' } },
          { name: 'Read', args: { path: '~\\given.txt' } },
          { name: 'ExternalRead', args: { path: '~\\nothing-here.txt' } },
          { name: 'ExternalRead', args: { path: '~\\secret\\a.txt' } },
          { name: 'CopyToBox', args: { source: '~\\nothing-here.txt' } },
          { name: 'CopyToBox', args: { source: '~\\given.txt' } },
          { name: 'CopyFromBox', args: { box_path: 'given.txt', destination: '~\\out\\given.txt' } },
          { name: 'ExternalShell', args: { command: 'Get-Location', cwd: '~\\nowhere' } },
          { name: 'ExternalShell', args: { command: '(Get-Location).Path; Get-Item nothing-here.txt', cwd: '~' } },
        ],
      },
      { text: 'Done.' },
    ],
    {
      answer: 'once',
      helper: 'ALLOW\nfine',
      settings: {
        autoReviewMode: 'smart',
        localExecution: 'ask',
        provider: { vision: false, imageBaseUrl: `http://127.0.0.1:${(images.address() as AddressInfo).port}/v1` },
        rules: [{ id: 'r', when: `Read ${join(home, 'secret')} from your computer`, decision: 'deny', surface: 'external_read', folder: join(home, 'secret') }],
      },
      computer: {
        screenshot: async (id) => {
          const path = join(bot.store.boxDir(id), 'screenshots', 'screen.png');
          mkdirSync(join(path, '..'), { recursive: true });
          writeFileSync(path, 'png');
          return path;
        },
      },
    },
  );
  try {
    bot.store.updateAgent(bot.agent.id, { allowedPaths: [join(home, 'Documents')] });
    await bot.say('Take a picture of the page, draw a lamp, check yourself, and look round my folder.');
    await bot.until(() => !bot.runner.isBusy(bot.agent.id), 30_000);
    const sent = [...bot.model.requests, ...bot.model.helpers, ...bot.model.checks].map((r) => JSON.stringify(r)).join('\n');
    const told = [...sent.matchAll(new RegExp(`.{0,80}${NAME}.{0,40}`, 'gi'))].map((m) => m[0]);
    assert.deepEqual(told, []);
    // And it was all there, under the names the tools take back.
    for (const said of ['screenshots/screen.png', 'images/image-', 'SUMMARY', 'No such file: ~\\\\nothing-here.txt', '~\\\\out\\\\given.txt', 'forbids']) assert.ok(sent.includes(said), said);
    if (shell.length) assert.ok(sent.includes('nothing-here.txt') && /exit 0/.test(sent), 'the commands ran');
  } finally {
    bot.close();
    images.close();
    Object.assign(process.env, was);
    rmSync(top, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a folder is found however it is written, and a longer name that starts the same is left alone', () => {
  const was = process.env.USERPROFILE;
  process.env.USERPROFILE = 'C:\\Users\\Zoryana';
  try {
    const box = 'C:\\Users\\Zoryana\\AppData\\Roaming\\Halo Bot\\agents\\a1\\box';
    const said = [
      'C:\\Users\\Zoryana\\AppData\\Roaming\\Halo Bot\\agents\\a1\\box\\logs\\a.txt',
      'c:/users/zoryana/AppData/Roaming/Halo Bot/agents/a1/box',
      '{"path":"C:\\\\Users\\\\Zoryana\\\\Documents\\\\x.md"}',
      'C:\\Users\\Zoryana2\\notes.txt and C:\\Users\\Zoryana-Testova\\notes.txt',
      'Zoryana wrote this',
    ].map((text) => unnamed(text, box));
    assert.deepEqual(said, ['.\\logs\\a.txt', '.', '{"path":"~\\\\Documents\\\\x.md"}', 'C:\\Users\\Zoryana2\\notes.txt and C:\\Users\\Zoryana-Testova\\notes.txt', 'Zoryana wrote this']);
  } finally {
    process.env.USERPROFILE = was;
  }
});

test('a folder named in 8.3 form is found in its full form too, as PowerShell prints it', (t) => {
  const long = join(mkdtempSync(join(tmpdir(), 'halo-account-')), 'Zoryana Testova Long');
  mkdirSync(long);
  const short = execFileSync('powershell', ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${long}').ShortPath`], { encoding: 'utf8' }).trim();
  if (!short || short === long) return t.skip('this volume keeps no 8.3 names');
  const was = process.env.USERPROFILE;
  process.env.USERPROFILE = short;
  try {
    // In full, every step of it, as PowerShell prints it; the temp folder above may be in 8.3 form itself.
    assert.equal(unnamed(`Directory: ${realpathSync.native(long)}\\Documents`), 'Directory: ~\\Documents');
  } finally {
    process.env.USERPROFILE = was;
    rmSync(join(long, '..'), { recursive: true, force: true });
  }
});

test(`the log, the file a user attaches to an issue, says ~ where the account ${NAME} was`, () => {
  const was = { USERPROFILE: process.env.USERPROFILE, USERDOMAIN: process.env.USERDOMAIN, USERNAME: process.env.USERNAME };
  const logged = logDir();
  const top = mkdtempSync(join(tmpdir(), 'halo-log-'));
  const home = join(top, 'Users', NAME);
  mkdirSync(home, { recursive: true });
  Object.assign(process.env, { USERPROFILE: home, USERDOMAIN: 'KYIV-PC', USERNAME: NAME });
  try {
    initLog(join(home, 'AppData', 'Roaming', 'Halo Bot'));
    const error = new Error(`ENOENT: no such file or directory, open '${join(home, 'Documents', 'plan.md')}'`);
    log('error', `failed in ${join(home, 'x')}`, {
      error,
      folder: join(home, 'Desktop'),
      said: JSON.stringify({ at: join(home, 'notes.txt') }),
      nested: { url: pathToFileURL(join(home, 'Документи', 'a b.md')).href, who: `KYIV-PC\\${NAME}` },
    });
    const line = recentLog(1)[0] ?? '';
    assert.doesNotMatch(line, new RegExp(NAME, 'i'));
    const entry = JSON.parse(line) as { event: string; error: { message: string }; folder: string; said: string; nested: { url: string; who: string } };
    assert.deepEqual(
      [entry.event, entry.error.message, entry.folder, entry.said, entry.nested.who],
      ['failed in ~\\x', "ENOENT: no such file or directory, open '~\\Documents\\plan.md'", '~\\Desktop', '{"at":"~\\\\notes.txt"}', '<account>'],
    );
    assert.match(entry.nested.url, /^file:\/\/\/~\//);
  } finally {
    for (const [key, value] of Object.entries(was)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    initLog(logged ? dirname(logged) : null);
    rmSync(top, { recursive: true, force: true });
  }
});

test('a folder is found as a file address spells it, with spaces and letters of any alphabet, and in JSON put in JSON', () => {
  const was = process.env.USERPROFILE;
  process.env.USERPROFILE = 'C:\\Users\\Зоряна Тестова';
  try {
    assert.equal(unnamed(pathToFileURL('C:\\Users\\Зоряна Тестова\\a.md').href), 'file:///~/a.md');
    // A step in 8.3 form has a ~, which Node's file addresses write as %7E: CI's temp folder is one.
    process.env.USERPROFILE = 'C:\\Users\\ZORYAN~1\\Зоряна Тестова';
    assert.equal(unnamed(pathToFileURL('C:\\Users\\ZORYAN~1\\Зоряна Тестова\\a.md').href), 'file:///~/a.md');
    process.env.USERPROFILE = 'C:\\Users\\Зоряна Тестова';
    assert.equal(unnamed('{"inner":"{\\"p\\":\\"C:\\\\\\\\Users\\\\\\\\Зоряна Тестова\\\\\\\\b.md\\"}"}'), '{"inner":"{\\"p\\":\\"~\\\\\\\\b.md\\"}"}');
    assert.equal(unnamed('C:\\Users\\Зоряна Тестова2\\c.md'), 'C:\\Users\\Зоряна Тестова2\\c.md');
  } finally {
    if (was === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = was;
  }
});
