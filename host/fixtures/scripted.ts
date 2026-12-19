// A model server that plays a script, and a bot wired to it: what the turn tests run on.
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetBox } from '../box.ts';
import { resetQuirks } from '../provider.ts';
import { Runner, type RunnerOptions } from '../runner.ts';
import { Store } from '../store.ts';
import type { ComputerPort } from '../tools.ts';
import type { HaloEvent, Settings } from '../types.ts';

export interface Step {
  text?: string;
  thinking?: string;
  calls?: { name: string; args: Record<string, unknown> }[];
  /** Sends the text and then nothing, until the caller hangs up. */
  hang?: boolean;
  fail?: { status: number; body: string };
  /** This step answers the request to go over the result, which is otherwise answered "ok". */
  onCheck?: boolean;
  /** Runs just before the answer goes out. */
  before?: () => void | Promise<void>;
}

export interface Request {
  messages: { role: string; content: string; tool_calls?: { id: string; function: { name: string } }[]; tool_call_id?: string }[];
  tools?: { function: { name: string } }[];
  [key: string]: unknown;
}

/** Plays `steps` in order, one per streamed request; past the end it says "ok". Helper calls get `helper`, or the failure it gives. */
export async function scriptedModel(steps: Step[], helper: string | ((body: Request) => string | NonNullable<Step['fail']>) = 'NONE') {
  const requests: Request[] = [];
  const helpers: Request[] = [];
  const checks: Request[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    if (req.url?.endsWith('/props')) return void res.end(JSON.stringify({ default_generation_settings: { n_ctx: 32_768 }, modalities: { vision: true } }));
    const body = JSON.parse(raw || '{}') as Request;
    if (body.stream !== true) {
      helpers.push(body);
      const said = typeof helper === 'string' ? helper : helper(body);
      if (typeof said !== 'string') return void res.writeHead(said.status, { 'content-type': 'application/json' }).end(said.body);
      return void res.end(JSON.stringify({ choices: [{ message: { content: said } }] }));
    }
    // Asked to go over its answer it finds nothing wrong, unless a step is there to say otherwise.
    const checking = String(body.messages.at(-1)?.content).startsWith('[Halo] Before this goes out');
    if (checking) checks.push(body);
    if (checking && !steps[requests.length]?.onCheck) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return void res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }
    requests.push(body);
    const n = requests.length;
    const step = steps[n - 1] ?? { text: 'ok' };
    await step.before?.();
    if (step.fail) return void res.writeHead(step.fail.status, { 'content-type': 'application/json' }).end(step.fail.body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: object, rest: object = {}) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, ...rest }] })}\n\n`);
    if (step.thinking) send({ reasoning_content: step.thinking });
    if (step.text) send({ content: step.text });
    if (step.hang) return;
    step.calls?.forEach((call, index) => send({ tool_calls: [{ index, id: `call_${n}_${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }));
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 9 }, timings: { cache_n: 800 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    helpers,
    checks,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export const stubComputer = (over: Partial<ComputerPort> = {}): ComputerPort => ({
  ensure: async () => {},
  handOver: async () => {},
  navigate: async (_id, url) => ({ url, title: 'a page' }),
  address: () => '',
  act: async () => 'Clicked.',
  readPage: async () => 'the page',
  screenshot: async () => '',
  snapshot: async () => 'e1 button "Send"',
  look: async () => ({ text: 'e1 button "Send"', path: '' }),
  describeTarget: async () => undefined,
  search: async () => [],
  ...over,
});

/** One bot on a scripted model, in a temporary folder that goes away with it. */
export async function botOn(
  steps: Step[],
  opts: {
    helper?: Parameters<typeof scriptedModel>[1];
    settings?: Partial<Omit<Settings, 'provider'>> & { provider?: Partial<Settings['provider']> };
    computer?: Partial<ComputerPort>;
    runner?: Partial<RunnerOptions>;
    /** Answers every approval at once. */
    answer?: 'once' | 'always' | 'no' | 'never';
  } = {},
) {
  resetQuirks();
  const model = await scriptedModel(steps, opts.helper);
  const root = mkdtempSync(join(tmpdir(), 'halo-test-'));
  const store = new Store(root);
  store.saveSettings({ ...opts.settings, provider: { ...store.getSettings().provider, baseUrl: model.url, model: 'scripted', ...opts.settings?.provider } });
  const agent = store.createAgent({ name: 'Ann' });
  const events: HaloEvent[] = [];
  const runner: Runner = new Runner({
    store,
    computer: stubComputer(opts.computer),
    memoryDelayMs: 60_000,
    emit: (event) => {
      events.push(event);
      if (event.type === 'approval' && opts.answer) runner.resolveApproval(event.approval.id, opts.answer);
    },
    ...opts.runner,
  });
  const until = async (what: () => boolean, ms = 10_000) => {
    for (const end = Date.now() + ms; !what(); ) {
      if (Date.now() > end) throw new Error(`waited ${ms} ms: ${JSON.stringify(store.transcript(agent.id).map((m) => m.text || m.event?.label || '(cards)'))}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return {
    model,
    store,
    agent,
    runner,
    events,
    until,
    /** Sends a message and waits for everything it starts to finish. */
    async say(text: string) {
      runner.submitUserMessage(agent.id, text);
      await until(() => !runner.isBusy(agent.id));
    },
    /** What the bot told the user. */
    told: () => store.transcript(agent.id).filter((m) => m.role === 'agent' && m.text).map((m) => m.text),
    /** Halo's own lines in the transcript. */
    lines: () => store.transcript(agent.id).flatMap((m) => (m.event ? [m.event.label] : [])),
    approvals: () => events.flatMap((e) => (e.type === 'approval' ? [e.approval] : [])),
    close() {
      runner.forget(agent.id);
      model.close();
      store.flush();
      // A box a command ran in has a profile in Windows until it is forgotten: one per test run piled up.
      for (const { id } of store.listAgents()) forgetBox(store.boxDir(id));
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
