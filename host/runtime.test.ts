// Things that went wrong between one turn and the next: in memory, on disk, in a room, at the phone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fitHistory } from './context.ts';
import { isEcho } from './delivery.ts';
import { botOn, scriptedModel, stubComputer } from './fixtures/scripted.ts';
import { dropOldest, repairHistory } from './history.ts';
import { McpManager } from './mcp.ts';
import { parseContentToolCalls, type ChatMessage } from './provider.ts';
import { Runner } from './runner.ts';
import { Scheduler } from './scheduler.ts';
import { DEFAULT_SETTINGS, Store } from './store.ts';
import { toTelegramHtml } from './telegram.ts';

test('what is said while the model reads the last exchange is read too', async () => {
  let markExtractStarted!: () => void;
  const extractStarted = new Promise<void>((r) => {
    markExtractStarted = r;
  });
  let resumeExtract!: () => void;
  const holdExtract = new Promise<void>((r) => {
    resumeExtract = r;
  });

  let extractCalls = 0;
  const prompts: string[] = [];
  let step = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    if (req.url?.endsWith('/props')) return void res.end(JSON.stringify({ default_generation_settings: { n_ctx: 32_768 } }));
    const body = JSON.parse(raw || '{}') as { stream?: boolean };
    if (body.stream !== true) {
      extractCalls += 1;
      prompts.push(raw);
      markExtractStarted();
      if (extractCalls === 1) await holdExtract;
      return void res.end(JSON.stringify({ choices: [{ message: { content: 'profile: User lives in Kyiv' } }] }));
    }
    step += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `Got reply ${step}` } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { address, port } = server.address() as { address: string; port: number };
  const root = mkdtempSync(join(tmpdir(), 'halo-mem-race-'));
  const store = new Store(root);
  store.saveSettings({ provider: { ...store.getSettings().provider, baseUrl: `http://${address}:${port}/v1`, model: 'scripted' } });
  const agent = store.createAgent({ name: 'Ann' });
  const runner = new Runner({ store, computer: stubComputer(), emit: () => {}, memoryDelayMs: 30 });
  const until = async (fn: () => boolean) => {
    for (let i = 0; i < 400 && !fn(); i++) await new Promise((r) => setTimeout(r, 10));
    if (!fn()) throw new Error('timed out');
  };
  try {
    runner.submitUserMessage(agent.id, 'I live in Kyiv and work on compilers every day.');
    await until(() => !runner.isBusy(agent.id));
    await extractStarted;

    // While extractMemories is in flight, Turn 2 runs and queues exchange 2.
    runner.submitUserMessage(agent.id, 'My dog is named Rex and we walk every morning.');
    await until(() => !runner.isBusy(agent.id));
    assert.equal(runner.memory(agent.id).queued().length, 2, 'exchange 2 should be queued on disk');

    resumeExtract();
    await until(() => prompts.some((p) => p.includes('Rex')) || runner.memory(agent.id).queued().some((e) => e.user.includes('Rex')));
    assert.ok(!prompts[0]!.includes('Rex'), 'the first reading began before it was said');
  } finally {
    runner.forget(agent.id);
    server.closeAllConnections();
    server.close();
    store.flush();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a short answer after a progress note still reaches the user', async () => {
  const bot = await botOn([
    { calls: [{ name: 'SendMessage', args: { text: 'Checking how many items are left...' } }] },
    { text: '42' },
  ]);
  try {
    await bot.say('How many items are left?');
    assert.deepEqual(
      { echo42: isEcho('42', ['Checking the count now...']), echoNo: isEcho('No', ['Looking into it...']), told: bot.told() },
      { echo42: false, echoNo: false, told: ['Checking how many items are left...', '42'] },
    );
  } finally {
    bot.close();
  }
});

test('a message sent through UseTool counts as having told the user', async () => {
  const bot = await botOn([
    { calls: [{ name: 'UseTool', args: { name: 'SendMessage', args: { text: 'Here is the answer.' } } }] },
    { text: '' },
    { text: 'Here is the answer again.' },
  ]);
  try {
    await bot.say('Tell me the answer.');
    assert.equal(bot.model.requests.length, 2, `turn should have ended after empty reply following SendMessage, made ${bot.model.requests.length} requests`);
  } finally {
    bot.close();
  }
});

test('after a refusal for length the history really gets shorter', async () => {
  const model = await scriptedModel([], 'Short summary of older turns.');
  try {
    const provider = { ...DEFAULT_SETTINGS.provider, baseUrl: model.url.replace('127.0.0.1', 'localhost'), model: 'm', contextBudget: 64_000 };
    const msgs: ChatMessage[] = [];
    for (let i = 0; i < 9; i++) {
      msgs.push({ role: 'user', content: `Turn ${i}: ` + 'x'.repeat(500) });
      msgs.push({ role: 'assistant', content: `Reply ${i}: ` + 'y'.repeat(500) });
    }
    const fit = await fitHistory(provider, msgs, { fixedTokens: 500, refused: true });
    assert.ok(fit.messages.length < 13, `on refusal fitHistory should not stop at keepLast=12 (${fit.messages.length} msgs) when budget*0.8 exceeds refused size`);
  } finally {
    model.close();
  }
});

test('dropping the oldest keeps a call together with its results', () => {
  const msgs: ChatMessage[] = [
    { role: 'user', content: 'Run two tools: ' + 'a'.repeat(1000) },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } },
        { id: 'c2', type: 'function', function: { name: 'Read', arguments: '{"path":"b"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', name: 'Read', content: 'result-one-' + '1'.repeat(1000) },
    { role: 'tool', tool_call_id: 'c2', name: 'Read', content: 'result-two-' + '2'.repeat(1000) },
  ];
  const dropped = dropOldest(msgs, 100);
  const repaired = repairHistory(dropped);
  assert.notEqual(
    dropped[1]?.role,
    'tool',
    `dropOldest produced roles=${JSON.stringify(dropped.map((m) => m.role))}, after repairHistory roles=${JSON.stringify(repaired.map((m) => m.role))}`,
  );
});

test('the list shows a streamed reply after a restart', async () => {
  const bot = await botOn([{ text: 'Final streamed answer from Ann' }]);
  try {
    await bot.say('Hello Ann');
    bot.store.flush();

    const cold = new Store(bot.store.root);
    const preview = cold.lastMessage(bot.agent.id);
    assert.equal(preview?.text, 'Final streamed answer from Ann', `cold lastMessage() returned "${preview?.text}" instead of the bot reply`);
  } finally {
    bot.close();
  }
});

test('a key that was replaced and then cleared stays cleared', () => {
  const root = mkdtempSync(join(tmpdir(), 'halo-seal-'));
  try {
    const badCodec = {
      encrypt: (v: string) => `enc(${v})`,
      decrypt: () => {
        throw new Error('wrong machine');
      },
    };
    const s0 = new Store(root);
    s0.saveSettings({ provider: { ...s0.getSettings().provider, apiKey: 'enc:v1:OLD_UNREADABLE' } });

    const s1 = new Store(root, badCodec);
    assert.equal(s1.getSettings().provider.apiKey, '');

    s1.saveSettings({ provider: { ...s1.getSettings().provider, apiKey: 'sk-new-key' } });
    s1.saveSettings({ provider: { ...s1.getSettings().provider, apiKey: '' } });

    const onDisk = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8')) as { provider: { apiKey: string } };
    assert.equal(onDisk.provider.apiKey, '', `expected cleared apiKey on disk, got: ${onDisk.provider.apiKey}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Telegram gets bold code, bold links and ampersands as they were meant', () => {
  assert.deepEqual(
    {
      amp: toTelegramHtml('**a & b**'),
      code: toTelegramHtml('**`hello`**'),
      link: toTelegramHtml('**[Google](https://google.com)**'),
    },
    {
      amp: '<b>a &amp; b</b>',
      code: '<b><code>hello</code></b>',
      link: '<b><a href="https://google.com">Google</a></b>',
    },
  );
});

test('a call a model wrote as text keeps its words, and two in a row are two', () => {
  const withCommaColon = parseContentToolCalls('<|tool_call>call:SendMessage{text:<|"|>Done, note: see report<|"|>}<tool_call|>', ['SendMessage']);
  const twoBare = parseContentToolCalls('call:Read{path:"a.txt"}\ncall:Read{path:"b.txt"}', ['Read']);
  assert.deepEqual(
    {
      commaColonArgs: withCommaColon.calls[0]?.args,
      twoBareCalls: twoBare.calls.map(({ name, args }) => ({ name, args })),
    },
    {
      commaColonArgs: { text: 'Done, note: see report' },
      twoBareCalls: [{ name: 'Read', args: { path: 'a.txt' } }, { name: 'Read', args: { path: 'b.txt' } }],
    },
  );
});

test('a reaction in a room lands in the room', async () => {
  const bot = await botOn([
    { calls: [{ name: 'ReactToMessage', args: { emoji: '👍' } }] },
    { text: 'Reacted!' },
  ]);
  try {
    const channel = bot.store.createChannel('General', [bot.agent.id]);
    const userMsg = bot.runner.submitChannelMessage(channel.id, 'Good morning everyone!')!;
    await bot.until(() => !bot.runner.isBusy(bot.agent.id));
    const refreshed = bot.store.transcript(channel.id).find((m) => m.id === userMsg.id);
    assert.deepEqual(refreshed?.reactions, ['👍'], `expected 👍 reaction on channel message, got: ${JSON.stringify(refreshed?.reactions)}`);
  } finally {
    bot.close();
  }
});

test('a routine a bot makes shows when it runs next', async () => {
  const bot = await botOn([
    { calls: [{ name: 'CreateRoutine', args: { name: 'Morning check', prompt: 'Check news', daily_at: '09:00' } }] },
    { text: 'Created the routine.' },
  ]);
  try {
    await bot.say('Check the news every day at 9am.');
    const routines = bot.store.listRoutines();
    assert.equal(routines.length, 1);
    assert.ok(routines[0]!.nextRunAt, 'CreateRoutine must set nextRunAt');
    assert.equal(bot.runner.overview().next.length, 1, 'bot-created routine must appear in runner.overview().next');
  } finally {
    bot.close();
  }
});

test('a call to a plugin that is still starting waits for it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mcp-race-'));
  const script = join(dir, 'slow-mcp.mjs');
  writeFileSync(
    script,
    `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'slow', version: '1' } } }) + '\\n');
        }, 120);
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong' }] } }) + '\\n');
      }
    });
    `,
    'utf8',
  );
  const manager = new McpManager(() => [
    { id: 'slow', name: 'Slow', description: '', category: 'MCP', command: process.execPath, args: [script], enabled: true },
  ]);
  try {
    const boot = manager.startAll();
    const res = await manager.call('mcp__slow__ping', {});
    await boot;
    assert.deepEqual({ isError: res.isError, text: res.text }, { isError: false, text: 'pong' });
  } finally {
    manager.stopAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bot on somebody else's agent keeps its schedule without a model here", async () => {
  const root = mkdtempSync(join(tmpdir(), 'halo-sched-agui-'));
  const store = new Store(root);
  store.saveSettings({ provider: { ...store.getSettings().provider, model: '' } });
  const agent = store.createAgent({ name: 'Remote', endpoint: 'http://127.0.0.1:9999/agui' });
  let fired = false;
  const runner = new Runner({ store, computer: stubComputer(), emit: () => {} });
  const origSubmit = runner.submitSystemTurn.bind(runner);
  runner.submitSystemTurn = (...args) => {
    fired = true;
    return origSubmit(...args);
  };
  const scheduler = new Scheduler(store, runner, () => {});
  scheduler.providerHealthy = false;
  store.saveRoutine({
    id: 'r1',
    agentId: agent.id,
    name: 'Ping remote',
    prompt: 'Check status',
    triggers: [{ kind: 'interval', everyMinutes: 15 }],
    enabled: true,
    createdAt: Date.now() - 3600_000,
    nextRunAt: Date.now() - 1000,
  });
  try {
    scheduler.tick();
    assert.equal(fired, true, `AG-UI routine should fire without global provider.model; transcript=${JSON.stringify(store.transcript(agent.id).map((m) => m.event?.label))}`);
  } finally {
    runner.forget(agent.id);
    store.flush();
    rmSync(root, { recursive: true, force: true });
  }
});
