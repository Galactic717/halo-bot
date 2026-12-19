// Skills: the two shelves, the two formats, the files beside a skill, and how a small model gets to them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botOn } from './fixtures/scripted.ts';
import { buildCompactPrompt, buildSystemPrompt } from './prompt.ts';
import { SkillStore, parseSkill } from './skills.ts';
import { DEFAULT_SETTINGS, Store } from './store.ts';
import { CORE_TOOL_NAMES, findTools, TOOLS_BY_NAME, type ToolContext } from './tools.ts';

function shelves() {
  const root = mkdtempSync(join(tmpdir(), 'halo-skills-'));
  const store = new Store(join(root, 'data'));
  const agent = store.createAgent({ name: 'Lantern' });
  const builtIn = join(root, 'skills');
  mkdirSync(join(builtIn, 'meeting-notes', 'references'), { recursive: true });
  writeFileSync(
    join(builtIn, 'meeting-notes', 'SKILL.md'),
    '---\nname: meeting-notes\ndescription: >\n  Use this when somebody asks for the notes\n  of a meeting.\nlicense: MIT\n---\n\n# Notes\nRead references/template.md first.\n',
  );
  writeFileSync(join(builtIn, 'meeting-notes', 'references', 'template.md'), 'Decisions, then actions with an owner each.');
  writeFileSync(join(builtIn, 'meeting-notes', 'LICENSE'), 'MIT License');
  writeFileSync(join(builtIn, 'meeting-notes', 'picture.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
  mkdirSync(join(builtIn, 'shared'), { recursive: true });
  writeFileSync(join(builtIn, 'shared', 'SKILL.md'), '---\nname: shared\ndescription: the one that comes with Halo\n---\nbuilt in');
  const skills = new SkillStore(store, agent.id, builtIn);
  return { root, store, agent, skills, close: () => rmSync(root, { recursive: true, force: true }) };
}

test('front matter, a folded description, JSON quotes, and the old heading all read the same way', () => {
  assert.deepEqual(parseSkill('---\nname: "a \\"quoted\\" name"\ndescription: |\n  two\n  lines\n---\n\nbody', 'x'), { name: 'a "quoted" name', description: 'two lines', body: 'body' });
  assert.deepEqual(parseSkill("﻿---\r\nname: 'single'\r\n---\r\nbody\r\n", 'x'), { name: 'single', description: '', body: 'body' });
  assert.deepEqual(parseSkill('# Old one\n> use this when it is old\n\nthe recipe', 'x'), { name: 'Old one', description: 'use this when it is old', body: 'the recipe' });
  assert.equal(parseSkill('just text', 'fallback').name, 'fallback');
});

test("a bot sees its own skills and the ones that come with Halo; its own wins a name they share", () => {
  const s = shelves();
  try {
    s.skills.write('Shared', 'my own version', 'mine');
    const listed = s.skills.list();
    assert.deepEqual(listed.map((k) => [k.name, Boolean(k.builtIn)]), [['Shared', false], ['meeting-notes', true]]);
    assert.equal(s.skills.read('shared')?.body, 'mine');
    assert.equal(s.skills.read('meeting-notes')?.description, 'Use this when somebody asks for the notes of a meeting.');
    assert.deepEqual(s.skills.read('meeting-notes')?.files?.sort(), ['LICENSE', 'picture.png', 'references/template.md']);
    // What SaveSkill writes is the format other agents read: front matter, then the body.
    assert.match(readFileSync(join(s.store.agentDir(s.agent.id), 'skills', 'shared.md'), 'utf8'), /^---\nname: "Shared"\ndescription: "my own version"\n---\n\nmine\n$/);
  } finally {
    s.close();
  }
});

test('a file beside a skill is read, and nothing outside it, nor what is not text', () => {
  const s = shelves();
  try {
    assert.deepEqual(s.skills.readFile('meeting-notes', 'references/template.md'), { text: 'Decisions, then actions with an owner each.' });
    for (const outside of ['..\\shared\\SKILL.md', '../../data/settings.json', join(s.root, 'skills', 'shared', 'SKILL.md'), 'references', 'nothing.md']) {
      assert.ok('error' in s.skills.readFile('meeting-notes', outside), outside);
    }
    assert.deepEqual(s.skills.readFile('meeting-notes', 'picture.png'), { error: 'picture.png is not text.' });
    s.skills.write('One file', 'old kind', 'body');
    assert.match(JSON.stringify(s.skills.readFile('one-file', 'x.md')), /one file and has nothing beside it/);
  } finally {
    s.close();
  }
});

test('the ones that come with Halo are not a bot\'s to delete; its own are', async () => {
  const s = shelves();
  try {
    const run = (name: string, args: Record<string, unknown>) => TOOLS_BY_NAME.get(name)!.run({ skills: s.skills } as unknown as ToolContext, args);
    assert.match((await run('DeleteSkill', { name: 'meeting-notes' })).output, /comes with Halo/);
    assert.ok(s.skills.read('meeting-notes'));
    s.skills.write('Mine', 'mine', 'mine');
    assert.equal((await run('DeleteSkill', { name: 'Mine' })).output, 'Deleted.');
    assert.equal(s.skills.read('Mine'), undefined);
    const read = await run('ReadSkill', { name: 'meeting-notes' });
    assert.match(read.output, /# meeting-notes\n> Use this when[\s\S]*Read references\/template\.md first\.[\s\S]*Files beside it, read with ReadSkill and file: .*references\/template\.md/);
    assert.equal((await run('ReadSkill', { name: 'meeting-notes', file: 'references/template.md' })).output, 'Decisions, then actions with an owner each.');
    assert.match((await run('ReadSkill', { name: 'nope' })).output, /No skill by that name\. Skills: meeting-notes, shared\./);
  } finally {
    s.close();
  }
});

test('a small model has its skills listed and ReadSkill in hand, not two tools away', () => {
  const agent = { id: 'a', name: 'Lantern', title: '', description: '', avatar: { color: 'blue', face: 0 }, notifications: true, createdAt: 0, status: 'idle' as const, lastActivityAt: 0 };
  const base = { agent, memory: '', teammates: [], routines: [], channels: [], settings: { ...DEFAULT_SETTINGS } };
  const listed = buildCompactPrompt({ ...base, skills: ['meeting-notes — Use this when somebody asks for the notes of a meeting.'] });
  assert.match(listed, /# Skills\n.*ReadSkill it before you start.*\n- meeting-notes — Use this when somebody asks/);
  assert.ok(listed.indexOf('# Skills') < listed.indexOf('# Memory'), 'before the memory, which changes more often');
  assert.ok(!buildCompactPrompt({ ...base, skills: [] }).includes('# Skills'));
  assert.match(buildSystemPrompt({ ...base, skills: ['meeting-notes — notes'] }), /Skills: when one fits the job, ReadSkill it before you start, and follow it\.\n- meeting-notes — notes/);
  assert.ok((CORE_TOOL_NAMES as readonly string[]).includes('ReadSkill'));
});

test('FindTool reads a request in any alphabet, and lists everything when its words match nothing', () => {
  const schemas = [
    { name: 'CreateRoutine', description: 'Make a routine that runs on a schedule. Розклад.', parameters: { type: 'object', properties: {} } },
    { name: 'GenerateImage', description: 'Make a picture.', parameters: { type: 'object', properties: {} } },
  ];
  assert.match(findTools('розклад на ранок', schemas), /^CreateRoutine/);
  const none = findTools('намалюй мені щось', schemas);
  assert.match(none, /Nothing matched .* by name\. Tools you can call with UseTool:\n- CreateRoutine[\s\S]*- GenerateImage/);
});

test('ReadSkill is on the wire of a bot that has something to read, and only then', async () => {
  const s = shelves();
  const offered = async (skillsDir?: string) => {
    const bot = await botOn([{ text: 'ok' }], { runner: { ...(skillsDir ? { skillsDir } : {}) } });
    try {
      await bot.say('hello');
      return ((bot.model.requests[0] as { tools?: { function: { name: string } }[] }).tools ?? []).map((t) => t.function.name);
    } finally {
      bot.close();
    }
  };
  try {
    assert.ok((await offered(join(s.root, 'skills'))).includes('ReadSkill'));
    const without = await offered();
    assert.ok(without.includes('Shell') && !without.includes('ReadSkill'), without.join(' '));
  } finally {
    s.close();
  }
});
