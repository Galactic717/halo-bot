// The questions a bot is waiting on: asked, answered, remembered, or set aside so the work goes on.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { approvalScope } from './commands.ts';
import { readJson, writeJson } from './files.ts';
import type { Store } from './store.ts';
import type { ApprovalDecision, ApprovalRequest, AutoReviewRule, HaloEvent } from './types.ts';

/** The call behind a question, kept so it can still be made after the turn that asked has moved on. */
export interface HeldCall {
  tool: string;
  args: Record<string, unknown>;
  channelId?: string;
}

interface Waiting {
  request: ApprovalRequest;
  call: HeldCall;
  /** The turn holding still for the answer; gone once the question was set aside. */
  settle?: (answer: ApprovalDecision | 'set aside') => void;
}

export type NewQuestion = Omit<ApprovalRequest, 'id' | 'createdAt' | 'agentName' | 'question'>;

const QUESTIONS: Record<ApprovalRequest['surface'], (bot: string) => string> = {
  external_shell: (bot) => `Allow ${bot} to run a command on your computer?`,
  external_read: (bot) => `Allow ${bot} to read this from your computer?`,
  file_write: (bot) => `Allow ${bot} to write this onto your computer?`,
  browser: (bot) => `Allow ${bot} to press this?`,
  web: (bot) => `Allow ${bot} to open this address?`,
  shell: (bot) => `Allow ${bot} to run this command?`,
  automation: (bot) => `Allow ${bot} to change your automations?`,
  plugin: (bot) => `Allow ${bot} to do this in a service you connected?`,
  agent_write: (bot) => `Allow ${bot} to change this?`,
};

export class Approvals {
  private waiting = new Map<string, Waiting>();
  private store: Store;
  private emit: (event: HaloEvent) => void;
  private onLateAnswer: (request: ApprovalRequest, call: HeldCall, allowed: boolean) => void;

  constructor(opts: {
    store: Store;
    emit: (event: HaloEvent) => void;
    /** A question that had been set aside was answered; the turn that asked it is long over. */
    onLateAnswer: (request: ApprovalRequest, call: HeldCall, allowed: boolean) => void;
  }) {
    this.store = opts.store;
    this.emit = opts.emit;
    this.onLateAnswer = opts.onLateAnswer;
    // Set-aside questions outlive the app: the bot was told somebody will answer.
    for (const kept of readJson<Waiting[]>(this.path, [])) {
      if (this.store.getAgent(kept.request.agentId)) this.waiting.set(kept.request.id, kept);
    }
  }

  private get path() {
    return join(this.store.root, 'approvals.json');
  }

  private persist() {
    writeJson(
      this.path,
      [...this.waiting.values()].filter((w) => !w.settle).map(({ request, call }) => ({ request, call })),
    );
  }

  list(): ApprovalRequest[] {
    return [...this.waiting.values()].map((w) => w.request);
  }

  /** Whether a turn of this bot is standing still for an answer. */
  isHolding(agentId: string): boolean {
    return [...this.waiting.values()].some((w) => w.settle && w.request.agentId === agentId);
  }

  /**
   * Asks, and waits up to `patienceMs` for the answer. After that the question is set aside: the turn
   * gets 'set aside' and carries on with whatever does not depend on it, the card stays up, and the
   * answer, whenever it comes, arrives through `onLateAnswer`.
   *
   * A question used to hold the whole turn for as long as nobody was looking, so a bot asked to do ten
   * things at night stopped at the first that needed a yes.
   */
  ask(input: NewQuestion, call: HeldCall, patienceMs: number, signal?: AbortSignal): Promise<ApprovalDecision | 'set aside'> {
    if (signal?.aborted) return Promise.resolve('stopped');
    const agentName = this.store.getAgent(input.agentId)?.name ?? 'this bot';
    const request: ApprovalRequest = { ...input, agentName, question: approvalScope(input).kind === 'site' ? `Allow ${agentName} to open ${new URL(input.url!).host}?` : QUESTIONS[input.surface](agentName), id: randomUUID(), createdAt: Date.now() };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const held = this.waiting.get(request.id);
        if (!held) return;
        held.settle?.('set aside');
        delete held.settle;
        this.persist();
      }, patienceMs);
      timer.unref?.();
      // Whoever asked was stopped: the card goes with them, and can no longer be said yes to.
      const onAbort = () => this.resolve(request.id, 'stopped');
      const settle = (answer: ApprovalDecision | 'set aside') => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(answer);
      };
      // Registered before it is announced: a listener that answers at once must find it here.
      this.waiting.set(request.id, { request, call, settle });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.emit({ type: 'approval', approval: request });
    });
  }

  resolve(id: string, decision: ApprovalDecision) {
    const held = this.waiting.get(id);
    if (!held) return;
    this.waiting.delete(id);
    const allowed = decision === 'always' || decision === 'once';
    if (decision === 'always' || decision === 'never') this.remember(held.request, decision);
    if (held.settle) held.settle(decision);
    else {
      this.persist();
      if (decision !== 'stopped') this.onLateAnswer(held.request, held.call, allowed);
    }
    this.emit({ type: 'approval.resolved', id, approved: allowed });
  }

  /** Settles what a stopped turn was standing still for. Questions already set aside stay. */
  stop(agentId: string, channelId?: string) {
    for (const [id, held] of [...this.waiting]) {
      if (held.settle && held.request.agentId === agentId && (channelId === undefined || held.call.channelId === channelId)) this.resolve(id, 'stopped');
    }
  }

  forget(agentId: string) {
    for (const [id, held] of [...this.waiting]) if (held.request.agentId === agentId) this.resolve(id, 'stopped');
  }

  /**
   * Writes the rule behind "Always" and "Never", scoped to what the card said it would be.
   *
   * Rules used to be matched on the words of the approval line: saying no to reading one file refused
   * every file from then on, and yes to one was yes to all.
   */
  private remember(request: ApprovalRequest, decision: 'always' | 'never') {
    const scope = approvalScope(request);
    if (scope.kind === 'none') return;
    if (scope.kind === 'site' && decision === 'always') {
      const listed = this.store.getAgent(request.agentId)?.allowedDomains ?? [];
      this.store.updateAgent(request.agentId, { allowedDomains: [...new Set([...listed, scope.site])] });
      return this.emit({ type: 'agents', agents: this.store.listAgents() });
    }
    const rule: AutoReviewRule = {
      id: randomUUID(),
      when: request.summary,
      decision: decision === 'always' ? 'allow' : 'deny',
      // An address that was refused is refused to the browser and to WebFetch alike.
      ...(scope.kind === 'site' ? { host: scope.site } : scope.kind === 'host' && decision === 'never' ? {} : { surface: request.surface }),
      ...(scope.kind === 'command' ? { commandPrefix: scope.text, ...(scope.exact ? { commandExact: true } : {}) } : {}),
      ...(scope.kind === 'folder' ? { folder: scope.path } : {}),
      ...(scope.kind === 'host' ? { host: scope.host } : {}),
      ...(scope.kind === 'tool' ? { tool: scope.tool } : {}),
    };
    const same = (r: AutoReviewRule) =>
      (r.surface === rule.surface || (rule.host !== undefined && !(r.surface && rule.surface))) && r.commandPrefix === rule.commandPrefix && r.folder === rule.folder && r.host === rule.host && r.tool === rule.tool;
    // Changing one's mind replaces the old answer instead of leaving both in the list.
    this.store.saveSettings({ rules: [...this.store.getSettings().rules.filter((r) => !same(r)), rule] });
    this.emit({ type: 'settings', settings: this.store.getSettings() });
  }
}
