// What is on disk after a bad moment, and the pure pieces of a conversation kept within its window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from './audit.ts';
import { compactHistory, estimateTokens, repairHistory, trimOldResults } from './history.ts';
import { CLIENT_INFO } from './mcp-http.ts';
import { MemoryStore } from './memory.ts';
import { mentionedNames } from './mentions.ts';
import { carriesData, isPrivateHost, webUrl } from './net.ts';
import { dangerFinding, hardlineFinding, isInsideAllowed } from './policy.ts';
import { classifyProviderError, ProviderError, type ChatMessage } from './provider.ts';
import { parsePortableBot } from './portable.ts';
import { SkillStore } from './skills.ts';
import { DEFAULT_SETTINGS, Store, type SecretCodec } from './store.ts';
import { parseTrigger, runShell } from './tools.ts';
import { searchPast } from './tools/planning.ts';
import { scriptedModel } from './fixtures/scripted.ts';
import type { Message } from './types.ts';

function temp(run: (root: string) => void | Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'halo-disk-'));
    try {
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  };
}

const message = (agentId: string, id: string, text: string): Message => ({ id, agentId, role: 'user', text, createdAt: 1 });
const codec = (decrypt: SecretCodec['decrypt'] = (v) => Buffer.from(v, 'base64').toString()): SecretCodec => ({ encrypt: (v) => Buffer.from(v).toString('base64'), decrypt });

test('a correction is appended, survives a restart, and never rewrites the conversation', temp((root) => {
  const store = new Store(root);
  const { id } = store.createAgent({ name: 'A' });
  for (let i = 0; i < 50; i++) store.appendMessage(message(id, `m${i}`, `text ${i}`));
  const path = join(store.agentDir(id), 'transcript.jsonl');
  const before = readFileSync(path, 'utf8');
  store.updateMessage(id, 'm7', { reactions: ['👍'] });
  store.updateMessage(id, 'm7', { text: 'changed' });
  store.flush();
  const after = readFileSync(path, 'utf8');
  assert.ok(after.startsWith(before), 'what was there is still there, byte for byte');
  const again = new Store(root).transcript(id);
  assert.equal(again.length, 50);
  assert.deepEqual([again[7]!.text, again[7]!.reactions], ['changed', ['👍']]);
}));

test('a file torn by a crash loses its last line and nothing else', temp((root) => {
  const store = new Store(root);
  const { id } = store.createAgent({ name: 'A' });
  store.appendMessage(message(id, 'm1', 'kept'));
  appendFileSync(join(store.agentDir(id), 'transcript.jsonl'), '{"id":"m2","text":"half of');
  assert.deepEqual(new Store(root).transcript(id).map((m) => m.text), ['kept']);
}));

test('settings from an older build, or edited by hand, still start the app', temp((root) => {
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ onboarded: true, provider: { model: 'm' } }));
  const settings = new Store(root, codec()).getSettings();
  assert.deepEqual([settings.plugins, settings.rules, settings.provider.model, settings.onboarded], [[], [], 'm', true]);
}));

test('a key that cannot be opened right now is not thrown away', temp((root) => {
  new Store(root, codec()).saveSettings({ provider: { ...DEFAULT_SETTINGS.provider, apiKey: 'sk-real' } });
  const locked = new Store(root, codec(() => { throw new Error('keychain not ready'); }));
  assert.equal(locked.getSettings().provider.apiKey, '', 'it reads as missing, so Settings asks');
  locked.saveSettings({ theme: 'light' });
  assert.equal(new Store(root, codec()).getSettings().provider.apiKey, 'sk-real');
}));

test('plugin headers are sealed like every other credential', temp((root) => {
  new Store(root, codec()).saveSettings({ plugins: [{ id: 'p', name: 'P', description: '', category: 'MCP', command: '', args: [], headers: { Authorization: 'Bearer abc123' } }] });
  assert.ok(!readFileSync(join(root, 'settings.json'), 'utf8').includes('abc123'));
  assert.equal(new Store(root, codec()).getSettings().plugins[0]!.headers!.Authorization, 'Bearer abc123');
}));

test('a bot going to work and back does not touch its file', temp((root) => {
  const store = new Store(root);
  const { id } = store.createAgent({ name: 'A' });
  const path = join(store.agentDir(id), 'agent.json');
  rmSync(path);
  store.updateAgent(id, { status: 'working' });
  assert.ok(!existsSync(path));
}));

test('skills with names in any alphabet are separate skills', temp((root) => {
  const store = new Store(root);
  const skills = new SkillStore(store, store.createAgent({ name: 'A' }).id);
  skills.write('Звіт про ціни', 'коли треба звіт', 'крок 1');
  skills.write('Лист постачальнику', 'коли треба лист', 'крок 2');
  assert.equal(skills.list().length, 2);
  assert.equal(skills.read('звіт про ціни')!.body, 'крок 1');
}));

test('a mention works in any alphabet and means one name', () => {
  assert.deepEqual(mentionedNames(['Оленка', 'Ann', 'Ann Lee'], 'гей @оленка, глянь'), ['Оленка']);
  assert.deepEqual(mentionedNames(['Ann', 'Ann Lee'], 'ask @Ann Lee.'), ['Ann Lee']);
  assert.deepEqual(mentionedNames(['Ann'], 'mail ann@Ann.com or @Annabel'), []);
});

test('a link out of a granted folder or a box leads nowhere', temp((root) => {
  const [inside, secret] = [join(root, 'granted'), join(root, 'secret')];
  mkdirSync(inside);
  mkdirSync(secret);
  symlinkSync(secret, join(inside, 'link'), 'junction');
  assert.equal(isInsideAllowed(join(inside, 'a.txt'), [inside]), true);
  assert.equal(isInsideAllowed(join(inside, 'link', 'passwords.txt'), [inside]), false);
}));

test('the floor and the danger list read a command the way PowerShell does', () => {
  for (const command of [
    'Rem`ove-Item C:\\ -Recurse -Force',
    'C:\\Windows\\System32\\vssadmin.exe delete shadows /all',
    'Microsoft.PowerShell.Management\\Remove-Item C:\\ -Recurse',
    'powershell -Command Remove-Item C:\\ -Recurse -Force',
    "Remove-Item -LiteralPath 'C:\\' -Recurse -Force",
    'Remove-Item C:\\* -Recurse -Force',
    'for`mat C: /fs:ntfs',
    'bcd`edit /set {default} safeboot minimal',
  ]) {
    assert.ok(hardlineFinding(command), command);
  }
  for (const command of ['ri * -Recurse -Force', 'Remove-Item * -r -fo', 'powershell -ec ZQBjAGgAbwAgADEAZQBj', 'del * -Force']) assert.ok(dangerFinding(command), command);
  for (const command of ['npm run format', 'git commit -m "remove C:\\ from the docs"', 'Get-ChildItem C:\\ -Recurse', 'Remove-Item old.txt']) {
    assert.equal(hardlineFinding(command), null, command);
  }
});

test('which addresses are the user\'s own', () => {
  for (const host of ['localhost', '127.0.0.1', '10.0.0.4', '192.168.1.1', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]', 'fd00::1', 'nas', 'printer.local', '100.64.0.1']) assert.ok(isPrivateHost(host), host);
  for (const host of ['example.com', '8.8.8.8', '[2606:4700::1111]', '172.32.0.1', 'localhost.example.com']) assert.ok(!isPrivateHost(host), host);
  // However it is written, it is the same machine.
  assert.ok(isPrivateHost(webUrl('http://2130706433/')!.hostname));
  assert.ok(isPrivateHost(webUrl('http://0x7f.1/')!.hostname));
  assert.equal(webUrl('file:///C:/secret.txt'), undefined);
  assert.equal(webUrl('example.com/pricing')!.href, 'https://example.com/pricing');
  assert.equal(webUrl('localhost:3000')!.port, '3000');
});

test('a long address nobody gave the bot carries something', () => {
  const long = new URL(`https://a.example/?q=${'x'.repeat(200)}`);
  assert.ok(carriesData(long, () => false));
  assert.ok(!carriesData(long, (text) => text === long.href));
  assert.ok(!carriesData(new URL('https://a.example/search?q=gemma+4+context+size'), () => false));
});

test('overflow is recognised in every server\'s words, before it is taken for a bad request', () => {
  for (const text of [
    '400 Bad Request — {"error":{"message":"request (130014 tokens) exceeds the available context size (114688 tokens), try increasing it","type":"exceed_context_size_error"}}',
    "This model's maximum context length is 8192 tokens",
    'prompt is too long: 210000 tokens > 200000 maximum',
  ]) {
    assert.equal(classifyProviderError(new ProviderError(text, 400)), 'context_overflow', text);
  }
});

test('text that is not English is counted for what it costs', () => {
  const text = 'Перевір сторінку з цінами та напиши мені, що змінилося з учорашнього дня. '.repeat(50);
  const tokens = estimateTokens([{ role: 'user', content: text }]);
  // Gemma 4's own tokenizer says 1,201.
  assert.ok(tokens > 1100 && tokens < 1400, String(tokens));
  assert.ok(estimateTokens([{ role: 'user', content: '', images: ['a.png'] }]) >= 1000, 'a picture is not free');
});

const call = (id: string, name = 'Read'): ChatMessage => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] });
const result = (id: string, content = 'x'): ChatMessage => ({ role: 'tool', tool_call_id: id, name: 'Read', content });

test('every call has one answer and every answer a call', () => {
  const broken = [result('lost'), call('a'), { role: 'user', content: 'hm' } as ChatMessage, call('b'), result('b')];
  const fixed = repairHistory(broken);
  assert.deepEqual(fixed.map((m) => m.role), ['assistant', 'tool', 'user', 'assistant', 'tool']);
  assert.match(fixed[1]!.content, /interrupted/);
  const fine = [call('a'), result('a')];
  assert.deepEqual(repairHistory(fine), fine);
});

test('old results are cut short, recent ones and everything else stay whole', () => {
  const history = Array.from({ length: 10 }, (_, i) => [call(`c${i}`), result(`c${i}`, 'y'.repeat(5000))]).flat();
  const { messages, trimmed } = trimOldResults([{ role: 'user', content: 'z'.repeat(5000) }, ...history]);
  assert.equal(trimmed, 4);
  assert.equal(messages[0]!.content.length, 5000);
  assert.ok(messages[2]!.content.length < 600);
  assert.equal(messages.at(-1)!.content.length, 5000);
});

test('a long job folded up keeps the request word for word and starts on a turn', async () => {
  const model = await scriptedModel([], 'Files 0 to 20 were read.');
  const history: ChatMessage[] = [{ role: 'user', content: 'TASK: audit forty files' }, ...Array.from({ length: 30 }, (_, i) => [call(`c${i}`), result(`c${i}`)]).flat()];
  const provider = { ...DEFAULT_SETTINGS.provider, baseUrl: model.url, model: 'm' };
  const { messages, compacted } = await compactHistory(provider, history, { keepLast: 7 });
  assert.ok(compacted);
  assert.equal(messages[0]!.role, 'user');
  assert.match(messages[0]!.content, /Files 0 to 20[\s\S]*TASK: audit forty files/);
  assert.notEqual(messages[1]!.role, 'tool');
  model.close();

  const offline = { ...provider, baseUrl: 'http://127.0.0.1:1/v1' };
  assert.deepEqual(await compactHistory(offline, history, { keepLast: 7 }), { messages: history, compacted: false }, 'no summary, no loss');
});

test('something said long ago is found by other forms of its words', () => {
  const said = (text: string, at: number): Message => ({ ...message('a', String(at), text), createdAt: at });
  const found = searchPast('ціна підписки', [], [said('Погода гарна', 1), said('Ми домовились про ціну 24 долари за підписку Pro', 2), said('Pro — це план', 3)]);
  assert.match(found, /24 долари/);
  assert.ok(!found.includes('Погода'));
  assert.equal(searchPast('щось зовсім інше', [], [said('Погода гарна', 1)]), '');
});

test('an imported bot brings recipes, not files of its own choosing', () => {
  const bot = parsePortableBot({ kind: 'halo-bot', agent: { name: 'X' }, skills: [{ file: 'evil.exe', body: '' }, { file: '..\\x.md', body: '' }, { file: 'звіт.md', body: 'ok' }] });
  assert.deepEqual(bot!.skills.map((s) => s.file), ['звіт.md']);
});

test('a time that does not exist is not a schedule', () => {
  assert.equal(parseTrigger({ daily_at: '99:99' }), null);
  assert.equal(parseTrigger({ weekly_on: 'mon 24:00' }), null);
  assert.deepEqual(parseTrigger({ weekly_on: 'Monday 9:05' }), { kind: 'weekly', weekday: 1, hour: 9, minute: 5 });
});

test('a command on the user\'s computer speaks their language', { skip: process.platform !== 'win32' }, async () => {
  const { out } = await runShell('Write-Output "Привіт, Європо"', tmpdir(), new AbortController().signal);
  assert.equal(out.trim(), 'Привіт, Європо');
});

test('nothing temporary is left behind by a save', temp((root) => {
  const store = new Store(root);
  store.saveSettings({ theme: 'dark' });
  assert.deepEqual(readdirSync(root).filter((f) => f.endsWith('.tmp')), []);
}));

test('editing one line of a bot\'s memory leaves the rest as old as it was', temp((root) => {
  const store = new Store(root);
  const memory = new MemoryStore(store, store.createAgent({ name: 'A' }).id);
  const day = Date.UTC(2026, 2, 5);
  memory.add('profile', 'Lives in Kyiv', day);
  memory.add('log', 'Is writing a thesis', day);
  memory.importText(memory.exportText().replace('Kyiv', 'Lviv') + 'note: likes tea\n');
  const facts = new Map(memory.list().map((f) => [f.text, f]));
  assert.equal(facts.get('Is writing a thesis')!.createdAt, day);
  assert.ok(facts.get('Lives in Lviv')!.createdAt > day);
  assert.equal(facts.get('likes tea')!.tier, 'note');
  assert.equal(facts.size, 3);
}));

test('a long profile does not eat the window: the newest facts stay', temp((root) => {
  const store = new Store(root);
  const memory = new MemoryStore(store, store.createAgent({ name: 'A' }).id);
  memory.importText(Array.from({ length: 60 }, (_, i) => `profile: fact ${i} ${'x'.repeat(400)}`).join('\n'));
  const text = memory.render();
  assert.ok(text.length < 7500, `${text.length}`);
  assert.match(text, /fact 59 /);
  assert.doesNotMatch(text, /fact 2 /);
  assert.match(text, /older facts about the user/);
}));

test('an activity log with its end cut off no longer counts as whole', temp((root) => {
  const log = new AuditLog(root);
  const row = (n: number) => ({ at: n, agentId: 'a', agentName: 'A', tool: 'Shell', surface: 'shell' as const, summary: `row ${n}`, detail: '', outcome: 'allowed' as const, source: 'user' as const, matched: 'once' });
  for (let n = 1; n <= 4; n++) log.write(row(n));
  assert.equal(log.verify().intact, true);
  const path = join(root, 'audit.jsonl');
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  writeFileSync(path, `${lines.slice(0, 2).join('\n')}\n`);
  assert.match((new AuditLog(root).verify() as { reason?: string }).reason ?? '', /newest rows are missing/);
}));

test('old usage rows go once there are many, recent ones stay', temp((root) => {
  const store = new Store(root);
  const row = (at: number) => ({ at, agentId: 'a', model: 'm', promptTokens: 1, completionTokens: 1, seconds: 1 });
  writeFileSync(join(root, 'usage.jsonl'), [row(1), row(2), row(Date.now())].map((r) => JSON.stringify(r)).join('\n'));
  store.trimUsage();
  assert.equal(store.usage(0).length, 3, 'a small file is left alone');
  store.trimUsage(10);
  assert.equal(store.usage(0).length, 1);
}));

test('Halo tells plugins the version it really is', () => {
  assert.equal(CLIENT_INFO.version, (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version);
});
