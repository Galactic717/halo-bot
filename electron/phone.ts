// The user's private Telegram bot, joined to the bots here.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { approvalScope } from '../host/commands';
import { readJson, writeJson } from '../host/files';
import type { Runner } from '../host/runner';
import type { Store } from '../host/store';
import { TelegramBridge, type TelegramState } from '../host/telegram';
import type { Agent, HaloEvent, Message, PhoneStatus } from '../host/types';
import type { guardedHandle } from './window-guard';

export class Phone {
  private bridge: TelegramBridge | null = null;
  private status: PhoneStatus = { state: 'off' };
  private token = '';
  private closed = false;
  private store: Store;
  private runner: () => Runner;
  private emit: (event: HaloEvent) => void;

  constructor(store: Store, runner: () => Runner, emit: (event: HaloEvent) => void) {
    this.store = store;
    this.runner = runner;
    this.emit = emit;
  }

  private show(status: PhoneStatus) {
    this.status = status;
    this.emit({ type: 'phone', status });
  }

  private turn: Promise<void> = Promise.resolve();

  /**
   * Brings the bridge in line with the settings: on, off, or on with another token. One change at a time:
   * two at once each started a bridge, and the one nobody held on to fought the other for good.
   */
  apply(): Promise<void> {
    return (this.turn = this.turn.then(() => this.change()).catch((error: unknown) => this.show({ state: 'error', error: String((error as Error).message ?? error) })));
  }

  private async change() {
    const { enabled, token } = this.store.getSettings().telegram;
    const wanted = enabled ? token.trim() : '';
    if (wanted === this.token || this.closed) return;
    await this.drop();
    if (this.closed) return;
    this.token = wanted;
    if (!wanted) return this.show({ state: 'off' });

    const { store } = this;
    const runner = this.runner();
    const statePath = join(store.root, 'telegram.json');
    // The first part of a token is the bot's own number. Who is paired with one bot is not with another.
    const bot = wanted.split(':')[0]!;
    this.bridge = new TelegramBridge({
      token: wanted,
      load: () => {
        const { bot: of, ...state } = readJson<TelegramState & { bot?: string }>(statePath, {});
        return of === bot ? state : {};
      },
      save: (state) => writeJson(statePath, { ...state, bot }),
      onStatus: (status) => this.show(status),
      port: {
        bots: () => store.listAgents().filter((a) => !a.hidden).map(({ id, name, status }) => ({ id, name, status })),
        send: (botId, text, files) => void runner.submitUserMessage(botId, text, files),
        stop: (botId) => runner.stop(botId),
        approvals: () => runner.pendingApprovals().map((a) => ({ ...a, rememberable: approvalScope(a).kind !== 'none' })),
        resolve: (id, decision) => runner.resolveApproval(id, decision),
        inboxDir: (botId) => {
          const dir = join(store.agentDir(botId), 'from-phone');
          mkdirSync(dir, { recursive: true });
          return dir;
        },
      },
    });
    this.bridge.start();
  }

  /** For good, when Halo quits: after whatever change is under way, and with none to follow. */
  stop(): Promise<void> {
    this.closed = true;
    return this.turn.then(() => this.drop());
  }

  private async drop() {
    const { bridge } = this;
    this.bridge = null;
    this.token = '';
    await bridge?.stop();
  }

  said(agent: Agent, message: Message) {
    this.bridge?.botMessage(agent.id, agent.name, message.text, message.images ?? []);
  }

  /** Cards go out as they appear, and are marked when they are answered, wherever that happens. */
  heard(event: HaloEvent) {
    if (event.type === 'approval') this.bridge?.approvalAsked(event.approval.id);
    if (event.type === 'approval.resolved') this.bridge?.approvalResolved(event.id, event.approved);
  }

  register(handle: ReturnType<typeof guardedHandle>) {
    handle('halo:phone', () => this.status);
    handle('halo:phone.unpair', () => this.bridge?.unpair());
  }
}
