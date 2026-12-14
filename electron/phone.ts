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

  /** Brings the bridge in line with the settings: on, off, or on with another token. */
  async apply() {
    const { enabled, token } = this.store.getSettings().telegram;
    const wanted = enabled ? token.trim() : '';
    if (wanted === this.token) return;
    await this.stop();
    this.token = wanted;
    if (!wanted) return this.show({ state: 'off' });

    const { store } = this;
    const runner = this.runner();
    const statePath = join(store.root, 'telegram.json');
    this.bridge = new TelegramBridge({
      token: wanted,
      load: () => readJson<TelegramState>(statePath, {}),
      save: (state) => writeJson(statePath, state),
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

  async stop() {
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
