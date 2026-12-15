// Starting and stopping the llama.cpp launchers the user already has, and pointing Halo at the one that runs.
import { dialog, type BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { freeVramMiB, LocalServer, scanLaunchers, type ServerState } from '../host/localserver';
import { forgetServerInfo, listModels } from '../host/provider';
import type { Store } from '../host/store';
import type { HaloEvent, LocalModels, Settings } from '../host/types';
import type { guardedHandle } from './window-guard';

/** Where llama.cpp and its launchers usually are, when the user has not said. */
function usualFolder(): string {
  const places = [join(process.env.LOCALAPPDATA ?? '', 'Programs', 'llama.cpp'), join(process.env.USERPROFILE ?? '', 'llama.cpp'), 'C:\\llama.cpp', 'D:\\llama.cpp'];
  return places.find((dir) => existsSync(dir) && scanLaunchers(dir).length > 0) ?? '';
}

export class LocalModelControl {
  readonly server: LocalServer;
  private store: Store;
  private emit: (event: HaloEvent) => void;
  /** Called when the server comes up and when it goes away, so nothing is sent to one that is gone. */
  private onChange: () => void;

  constructor(store: Store, emit: (event: HaloEvent) => void, onChange: () => void) {
    this.store = store;
    this.emit = emit;
    this.onChange = onChange;
    this.server = new LocalServer({ onChange: (state) => this.changed(state) });
  }

  private save(patch: Partial<Settings>) {
    this.emit({ type: 'settings', settings: this.store.saveSettings(patch) });
  }

  private remember(patch: Partial<Settings['localModels']>) {
    this.save({ localModels: { ...this.store.getSettings().localModels, ...patch } });
  }

  private changed(state: ServerState) {
    this.emit({ type: 'local', state });
    if (state.state === 'ready') void this.connect(state.baseUrl, state.launcher.alias ?? '');
    else if (state.state === 'stopped' || state.state === 'error') this.onChange();
  }

  /** Points Halo at the server that just came up: its address, and the name it serves its model under. */
  private async connect(baseUrl: string, alias: string) {
    forgetServerInfo();
    // The key belongs to whichever service was set before, and has no business going to another one.
    const before = this.store.getSettings().provider;
    const models = await listModels({ ...before, baseUrl, apiKey: '' }).catch((): string[] => []);
    const [now, server] = [this.store.getSettings().provider, this.server.state()];
    // Stopped meanwhile, or the user has picked something else: that is the newer word.
    if (server.state !== 'ready' || server.baseUrl !== baseUrl || now.baseUrl !== before.baseUrl || now.model !== before.model) return;
    this.save({ provider: { ...now, baseUrl, apiKey: '', model: models.includes(alias) ? alias : (models[0] ?? alias) } });
    this.onChange();
  }

  async view(): Promise<LocalModels> {
    const dir = this.store.getSettings().localModels.dir || usualFolder();
    return { dir, launchers: dir ? scanLaunchers(dir) : [], freeVramMiB: await freeVramMiB(), state: this.server.state() };
  }

  /** The model that was running when Halo was last closed, started again if the user asked for that. */
  async resume() {
    const { autoStart, last } = this.store.getSettings().localModels;
    if (!autoStart || !last) return;
    const launcher = (await this.view()).launchers.find((l) => l.path === last);
    if (launcher) await this.server.start(launcher);
  }

  register(handle: ReturnType<typeof guardedHandle>, window: () => BrowserWindow | null) {
    handle('halo:local', () => this.view());
    handle('halo:local.start', async (_e, path: string) => {
      // Only a launcher Halo itself found in the chosen folder; not any path the page could name.
      const launcher = (await this.view()).launchers.find((l) => l.path === path);
      if (!launcher) throw new Error('That launcher is not in the folder any more.');
      this.remember({ last: path });
      void this.server.start(launcher);
    });
    handle('halo:local.stop', () => this.server.stop());
    handle('halo:local.folder', async () => {
      const win = window();
      const picked = win && (await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Where your llama.cpp launchers are' }));
      if (picked && !picked.canceled && picked.filePaths[0]) this.remember({ dir: picked.filePaths[0] });
      return this.view();
    });
  }
}
