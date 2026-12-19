// Work that goes on beside the conversation: background workers with a handful of tools, and long commands.
import { linuxReady } from './linux.ts';
import { canSee, estimateTokens, fitHistory, repairHistory } from './context.ts';
import { fenceContent, fenceToolResult } from './fence.ts';
import { textTokens } from './history.ts';
import { withPictures } from './pictures.ts';
import { unnamed } from './policy.ts';
import { chat, type ChatMessage } from './provider.ts';
import { SUBAGENT_TOOLS, subagentSystemPrompt, type SubagentKind, type SubagentRun } from './subagents.ts';
import { runShell, TOOLS, TOOLS_BY_NAME, type Tool, type ToolContext, type ToolResult } from './tools.ts';
import type { Store } from './store.ts';
import type { Settings, UsageRow } from './types.ts';

export interface TaskView {
  id: string;
  kind: string;
  description: string;
  status: 'running' | 'done' | 'error' | 'stopped';
  seconds: number;
  steps: number;
}

interface ShellRun {
  promise: Promise<{ code: number; out: string }>;
  abort: AbortController;
  done: boolean;
  command: string;
  agentId: string;
  startedAt: number;
}

/** What the runner lends a worker. Everything a worker does goes through the same gate as its bot. */
export interface WorkerHost {
  store: Store;
  provider(agentId: string): Settings['provider'];
  context(agentId: string, signal: AbortSignal, say: (text: string) => void): ToolContext;
  /** `history` is the worker's own, so that what it has read counts when it opens an address. */
  gate(agentId: string, tool: Tool, args: Record<string, unknown>, signal: AbortSignal, history: ChatMessage[]): Promise<{ allowed: true } | { allowed: false; output: string }>;
  usage(row: Omit<UsageRow, 'at' | 'agentId'> & { agentId: string }): void;
  /** Wakes the bot with something that finished. */
  wake(agentId: string, text: string, label: string): void;
}

const MAX_STEPS = 30;
const SHELL_LIMIT_MS = 30 * 60_000;
const newId = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
const secondsSince = (at: number) => Math.round((Date.now() - at) / 1000);

export class Workers {
  private runs = new Map<string, SubagentRun>();
  private shells = new Map<string, ShellRun>();
  private host: WorkerHost;

  constructor(host: WorkerHost) {
    this.host = host;
  }

  /** A narrow run of the same loop, with a few tools and no voice of its own: it reports to the bot that sent it. */
  dispatch(agentId: string, kind: SubagentKind, description: string, prompt: string): string {
    const run: SubagentRun = { id: newId('task'), kind, parentAgentId: agentId, description, status: 'running', startedAt: Date.now(), steps: [], abort: new AbortController(), report: '', inbox: [] };
    this.runs.set(run.id, run);
    void this.work(run, prompt);
    return run.id;
  }

  /** What is going on right now. Finished work is in the chat, not here. */
  list(agentId: string): TaskView[] {
    const workers = [...this.runs.values()]
      .filter((r) => r.parentAgentId === agentId && r.status === 'running')
      .map((r) => ({ id: r.id, kind: r.kind, description: r.description, status: r.status, seconds: secondsSince(r.startedAt), steps: r.steps.length }));
    const shells = [...this.shells]
      .filter(([, s]) => s.agentId === agentId && !s.done)
      .map(([id, s]) => ({ id, kind: 'shell', description: s.command.slice(0, 80), status: 'running' as const, seconds: secondsSince(s.startedAt), steps: 0 }));
    return [...workers, ...shells].sort((a, b) => b.seconds - a.seconds);
  }

  check(id: string): string {
    const run = this.runs.get(id);
    if (!run) return `No subagent called ${id}.`;
    const steps = run.steps.slice(-8).join('\n') || '(nothing yet)';
    return `${id} [${run.kind}] ${run.status}, ${secondsSince(run.startedAt)}s in.\nRecent actions:\n${steps}${run.report ? `\n\nReport:\n${run.report}` : ''}`;
  }

  stop(id: string): string {
    const run = this.runs.get(id);
    const shell = this.shells.get(id);
    if (!run && !shell) return `Nothing called ${id} is running.`;
    if (run) {
      run.status = 'stopped';
      run.abort.abort();
    }
    shell?.abort.abort();
    return `Stopped ${id}.`;
  }

  /**
   * A correction to a worker that is already running, rather than a replacement for it.
   *
   * Stopping a worker and dispatching a new one throws away everything it has already found to deliver
   * one sentence. The note is picked up before its next step, between two model calls.
   */
  message(id: string, text: string): string {
    const run = this.runs.get(id);
    if (!run) return `No subagent called ${id}.`;
    if (run.status !== 'running') return `${id} already finished (${run.status}). Its report is in your chat.`;
    if (!text.trim()) return 'Give it something to act on.';
    run.inbox.push(text.trim());
    return `Passed on to ${id}. It reads this before its next step and keeps everything it has done so far.`;
  }

  /** Stops a bot's workers. Long commands keep going unless `shells` is set: a dev server is meant to outlive a turn. */
  stopAll(agentId: string, shells = false) {
    for (const [id, run] of this.runs) if (run.parentAgentId === agentId && run.status === 'running') this.stop(id);
    if (shells) for (const [id, shell] of this.shells) if (shell.agentId === agentId && !shell.done) this.stop(id);
  }

  /** Nothing of a deleted bot may finish later and bring its folder back. */
  forget(agentId: string) {
    this.stopAll(agentId, true);
    for (const [id, run] of [...this.runs]) if (run.parentAgentId === agentId) this.runs.delete(id);
    for (const [id, shell] of [...this.shells]) if (shell.agentId === agentId) this.shells.delete(id);
  }

  /** Long commands run detached and wake the bot up when they finish. */
  startShell(agentId: string, command: string, cwd: string, confined = false): string {
    const id = newId('sh');
    const abort = new AbortController();
    const box = confined ? { dir: this.host.store.boxDir(agentId), network: this.host.store.getAgent(agentId)?.boxNetwork === true } : undefined;
    const promise = runShell(command, cwd, abort.signal, SHELL_LIMIT_MS, box);
    const entry: ShellRun = { promise, abort, done: false, command, agentId, startedAt: Date.now() };
    this.shells.set(id, entry);
    void promise.then(({ code, out }) => {
      entry.done = true;
      if (!this.shells.has(id)) return;
      if (abort.signal.aborted) return;
      const tail = out.trim().split('\n').slice(-20).join('\n');
      this.host.wake(agentId, `Background shell ${id} finished with exit ${code}.\nCommand: ${command}\nLast output:\n${fenceContent(`shell:${id}`, tail)}`, 'Background command finished');
    });
    return id;
  }

  async awaitShell(id: string, timeoutMs: number): Promise<string> {
    const entry = this.shells.get(id);
    if (!entry) return `No background shell called ${id}.`;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const result = await Promise.race([entry.promise, timeout]);
    clearTimeout(timer);
    if (result === null) return `${id} is still running. Keep working; you will be told when it finishes.`;
    return `exit ${result.code}\n${result.out || '(no output)'}`;
  }

  private async work(run: SubagentRun, prompt: string) {
    const { store } = this.host;
    const agentId = run.parentAgentId;
    const signal = run.abort.signal;
    const parent = store.getAgent(agentId)?.name ?? 'the bot that dispatched you';
    try {
      const allowed = SUBAGENT_TOOLS[run.kind];
      if (!allowed) throw new Error(`there is no "${String(run.kind)}" worker; use browser, research or shell`);
      const tools = TOOLS.filter((t) => allowed.includes(t.schema.name) && (t.schema.name !== 'Linux' || linuxReady())).map((t) => t.schema);
      // A worker dispatched by a bot runs on that bot's model, the same as the bot's own turns.
      const provider = this.host.provider(agentId);
      const ctx = this.host.context(agentId, signal, (text) => {
        run.report += `${text}\n`;
      });
      const system: ChatMessage = { role: 'system', content: subagentSystemPrompt(run.kind, parent) };
      const fixedTokens = estimateTokens([system]) + textTokens(JSON.stringify(tools));
      let history: ChatMessage[] = [{ role: 'user', content: prompt }];

      for (let step = 0; step <= MAX_STEPS && !signal.aborted; step++) {
        const last = step === MAX_STEPS;
        // A note from the parent lands between two model calls, never inside one.
        for (const note of run.inbox.splice(0)) {
          run.steps.push(`redirected: ${note.slice(0, 60)}`);
          history.push({ role: 'user', content: `[New instruction from ${parent}]\n${note}\nThis replaces anything it contradicts. Keep what you have already done.` });
        }
        if (last) history.push({ role: 'user', content: 'You are out of steps. Write your report now: what you found, what you did not get to.' });
        history = (await fitHistory(provider, history, { fixedTokens, signal })).messages;
        const startedAt = Date.now();
        const sees = history.some((m) => m.images?.length) && (await canSee(provider));
        const result = await chat(provider, [system, ...(await Promise.all(repairHistory(history).map((m) => withPictures(m, sees, store.boxDir(agentId)))))], last ? [] : tools, () => {}, signal);
        this.host.usage({
          agentId,
          model: result.model ?? provider.model,
          seconds: Math.round((Date.now() - startedAt) / 100) / 10,
          ...result.usage,
        });
        history.push({
          role: 'assistant',
          content: result.text,
          ...(result.toolCalls.length
            ? { tool_calls: result.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
            : {}),
        });
        if (result.text.trim()) run.report = result.text.trim();
        if (result.toolCalls.length === 0) break;

        const pictures: string[] = [];
        for (const call of result.toolCalls) {
          if (signal.aborted) break;
          run.steps.push(`${call.name} ${JSON.stringify(call.args).slice(0, 90)}`);
          const tool = TOOLS_BY_NAME.get(call.name);
          const { output, imagePath }: ToolResult = tool && tools.some((t) => t.name === call.name) ? await this.call(ctx, tool, call.args, signal, history) : { output: `${call.name} is not available to you.` };
          history.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: output });
          if (imagePath) pictures.push(imagePath);
        }
        if (pictures.length && (await canSee(provider))) history.push({ role: 'user', content: '[What that looked like. Look before your next step.]', images: pictures });
      }
      if (run.status === 'running') run.status = 'done';
    } catch (error) {
      if (run.status === 'running') run.status = 'error';
      run.report = `The worker failed: ${String((error as Error).message ?? error)}`;
    }

    // Stopped on purpose, or its bot is gone: nobody is waiting for this.
    if (run.status === 'stopped' || !this.runs.has(run.id)) return;
    // The report is written by a model that has been reading web pages and files, so it is outside
    // content like any other and comes back fenced. The description is Halo's own line and stays out.
    this.host.wake(agentId, `${run.description}\n\n${fenceContent(`task:${run.id}`, run.report || '(no report)')}`, `Background task ${run.id} finished`);
  }

  private async call(ctx: ToolContext, tool: Tool, args: Record<string, unknown>, signal: AbortSignal, history: ChatMessage[]): Promise<ToolResult> {
    try {
      const gate = await this.host.gate(ctx.agentId, tool, args, signal, history);
      if (signal.aborted) return { output: 'Stopped.' };
      const result = gate.allowed ? await tool.run(ctx, args) : { output: gate.output };
      return { ...result, output: fenceToolResult(tool.schema.name, result.output) };
    } catch (error) {
      return { output: unnamed(`Failed: ${String((error as Error).message)}`, this.host.store.boxDir(ctx.agentId)), isError: true };
    }
  }
}
