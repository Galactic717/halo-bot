// What the system prompt gives away about whose computer this is. It goes to whatever server runs the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { botOn } from './fixtures/scripted.ts';

for (const profile of ['full', 'compact'] as const) {
  test(`the ${profile} prompt names neither this computer nor the person using it`, async () => {
    const bot = await botOn([{ text: 'Hello.' }], { settings: { provider: { profile } } });
    try {
      const granted = join(homedir(), 'Invoices', '2026');
      bot.store.updateAgent(bot.agent.id, { allowedPaths: [granted, 'D:\\Work'] });
      await bot.say('Hi.');
      const prompt = bot.model.requests[0]!.messages[0]!.content;
      const said = [hostname(), homedir(), bot.store.root, `user ${userInfo().username}`].filter((name) => prompt.toLowerCase().includes(name.toLowerCase()));
      assert.deepEqual(said, []);
      // The folder itself is still named, the way a shell names it.
      assert.match(prompt, /~\\Invoices\\2026, D:\\Work/);
    } finally {
      bot.close();
    }
  });
}

test('a path from ~ is the folder it stands for, to the gate and to the tool alike', async () => {
  const dir = mkdtempSync(join(homedir(), 'AppData', 'Local', 'Temp', 'halo-tilde-'));
  const short = `~\\${dir.slice(homedir().length + 1)}`;
  mkdirSync(join(dir, 'closed'));
  writeFileSync(join(dir, 'open.txt'), 'GRANTED');
  writeFileSync(join(dir, 'closed', 'no.txt'), 'FORBIDDEN');
  const bot = await botOn([], {
    answer: 'no',
    settings: { autoReviewMode: 'rules', rules: [{ id: 'r', when: 'closed', decision: 'deny', surface: 'external_read', folder: join(dir, 'closed') }] },
  });
  try {
    bot.runner.updateAgent(bot.agent.id, { allowedPaths: [dir] });
    const read = (path: string) => bot.runner.runToolForTest(bot.agent.id, 'ExternalRead', { path });
    assert.match(await read(`${short}\\open.txt`), /GRANTED/);
    assert.match(await read(`${short}\\closed\\no.txt`), /forbids/);
    await bot.runner.runToolForTest(bot.agent.id, 'CopyToBox', { source: `${short}/open.txt`, destination: 'in.txt' });
    assert.match(await bot.runner.runToolForTest(bot.agent.id, 'CopyFromBox', { box_path: 'in.txt', destination: `${short}\\out.txt` }), /Copied/);
    assert.equal(bot.approvals().length, 0, 'the folder was granted, so nothing is asked');
    // Outside what was granted the card says where it really is.
    await read('~\\.halo-nothing-here.txt');
    assert.equal(bot.approvals()[0]?.path, join(homedir(), '.halo-nothing-here.txt'));
  } finally {
    bot.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
