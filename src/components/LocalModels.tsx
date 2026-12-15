import { useEffect, useState } from 'react';
import type { LocalModels as View, Settings } from '../../host/types';
import { ChipIcon, FolderIcon } from './Icons';
import { duration, Switch } from './ui';

const gigabytes = (mib: number) => `${(mib / 1024).toFixed(mib < 10_240 ? 1 : 0)} GB`;

/** The llama.cpp launchers on this computer: start one, see it load, stop it. */
export function LocalModels({ settings, onSave }: { settings: Settings; onSave: (patch: Partial<Settings>) => Promise<void> }) {
  const [view, setView] = useState<View | null>(null);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const load = () => void window.halo.localModels().then(setView);
    load();
    return window.halo.onEvent((event) => {
      if (event.type !== 'local') return;
      setView((cur) => cur && { ...cur, state: event.state });
      // Video memory is free again, or is not: ask rather than guess.
      if (event.state.state !== 'starting') load();
    });
  }, []);

  const state = view?.state;
  const starting = state?.state === 'starting';
  useEffect(() => {
    if (!starting) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [starting]);

  if (!view) return <p className="empty-note">Looking for model launchers…</p>;
  const current = state && state.state !== 'stopped' ? state.launcher.path : '';

  return (
    <div className="card local">
      {view.launchers.length === 0 && (
        <p className="setting-row__desc">
          Halo can start a llama.cpp model for you. Point it at the folder with your launchers: <code>.bat</code> or <code>.cmd</code> files that run <code>llama-server</code>.
        </p>
      )}
      {view.launchers.map((launcher) => {
        const mine = launcher.path === current;
        const short = !mine && launcher.minVramMiB !== undefined && view.freeVramMiB !== null && view.freeVramMiB < launcher.minVramMiB;
        return (
          <div className="setting-row" key={launcher.path}>
            <ChipIcon />
            <div className="setting-row__text">
              <div>{launcher.name}</div>
              <div className="setting-row__desc">
                {[
                  launcher.contextWindow ? `${Math.round(launcher.contextWindow / 1024)}k context` : '',
                  launcher.vision ? 'sees pictures' : '',
                  launcher.minVramMiB ? `wants ${gigabytes(launcher.minVramMiB)} of free video memory` : '',
                  `port ${launcher.port}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {mine && state?.state === 'starting' && (
                <div className="local__line" role="status">
                  <span className="spinner" /> Loading, {duration((now - state.sinceMs) / 1000)}. <span>{state.lastLine}</span>
                </div>
              )}
              {mine && state?.state === 'ready' && (
                <div className="local__line" data-tone="good" role="status">
                  {state.owned ? 'Running. Halo is using it.' : 'Already running. Halo is using it, and will leave it running.'}
                </div>
              )}
              {mine && state?.state === 'error' && (
                <div className="local__line" data-tone="bad" role="alert">
                  {state.message}
                </div>
              )}
              {short && <div className="local__line" data-tone="warn">Only {gigabytes(view.freeVramMiB!)} is free now.</div>}
            </div>
            {mine && (state?.state === 'starting' || state?.state === 'ready') ? (
              <button className="btn" onClick={() => void window.halo.stopLocalModel()}>
                {state.state === 'starting' ? 'Cancel' : state.owned ? 'Stop' : 'Let go'}
              </button>
            ) : (
              <button className="btn" onClick={() => void window.halo.startLocalModel(launcher.path)}>
                {mine ? 'Try again' : current ? 'Switch to this' : 'Start'}
              </button>
            )}
          </div>
        );
      })}
      {view.launchers.length > 0 && (
        <div className="setting-row">
          <div className="setting-row__text">
            <div>Start it with Halo</div>
            <div className="setting-row__desc">The last one you started comes back when Halo opens, and is stopped when Halo quits.</div>
          </div>
          <Switch on={settings.localModels.autoStart} label="Start it with Halo" onChange={(autoStart) => void onSave({ localModels: { ...settings.localModels, autoStart } })} />
        </div>
      )}
      <div className="local__folder">
        <FolderIcon size={13} />
        <span title={view.dir}>{view.dir || 'No folder chosen'}</span>
        <button className="btn" onClick={() => void window.halo.pickLocalFolder().then(setView)}>
          {view.dir ? 'Change' : 'Choose a folder'}
        </button>
      </div>
    </div>
  );
}
