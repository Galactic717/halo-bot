import { useEffect, useState } from 'react';
import type { PhoneStatus, Settings } from '../../host/types';
import { Switch, TextSetting } from './ui';

/** The bots, reached from a phone through a Telegram bot of the user's own. */
export function Phone({ settings, onSave }: { settings: Settings; onSave: (patch: Partial<Settings>) => Promise<void> }) {
  const [status, setStatus] = useState<PhoneStatus>({ state: 'off' });
  const { telegram } = settings;

  useEffect(() => {
    void window.halo.phone().then(setStatus);
    return window.halo.onEvent((event) => event.type === 'phone' && setStatus(event.status));
  }, []);

  const save = (patch: Partial<Settings['telegram']>) => void onSave({ telegram: { ...telegram, ...patch } });

  return (
    <>
      <h2>Phone</h2>
      <p className="setting-row__desc settings__lead">
        Talk to your bots and answer their permission requests from Telegram. It is a private bot only your chat can use. Messages pass through Telegram&apos;s servers, and this computer has to be on.
      </p>
      <div className="card">
        <div className="setting-row">
          <div className="setting-row__text">
            <div>Telegram bot token</div>
            <div className="setting-row__desc">
              In Telegram, write <code>/newbot</code> to{' '}
              <button className="link" onClick={() => void window.halo.openPath('https://t.me/BotFather')}>
                @BotFather
              </button>{' '}
              and paste what it gives you. It is sealed before it is written to disk.
            </div>
          </div>
          <TextSetting type="password" value={telegram.token} placeholder="123456:ABC…" aria-label="Telegram bot token" style={{ width: 240 }} onSave={(token) => save({ token })} />
        </div>
        <div className="setting-row">
          <div className="setting-row__text">
            <div>Reach my bots from Telegram</div>
            <div className="setting-row__desc">{says(status)}</div>
          </div>
          <Switch on={telegram.enabled} label="Reach my bots from Telegram" disabled={!telegram.token} onChange={(enabled) => save({ enabled })} />
        </div>
        {status.state === 'waiting_for_pairing' && status.pairingCode && (
          <div className="pairing" role="status">
            <div className="pairing__code">{status.pairingCode}</div>
            <div>
              Send this code to{' '}
              <button className="link" onClick={() => void window.halo.openPath(`https://t.me/${status.botUsername ?? ''}`)}>
                @{status.botUsername}
              </button>{' '}
              from your phone. The chat it comes from is the only one that will ever be answered.
            </div>
          </div>
        )}
        {status.state === 'connected' && (
          <div className="setting-row">
            <div className="setting-row__text">Connected to {status.pairedName ?? 'your chat'}</div>
            <button className="btn" onClick={() => void window.halo.unpairPhone()}>
              Disconnect this chat
            </button>
          </div>
        )}
      </div>
    </>
  );
}

function says(status: PhoneStatus): string {
  switch (status.state) {
    case 'connecting':
      return 'Connecting to Telegram…';
    case 'waiting_for_pairing':
      return 'On. One step left: tell it which chat is yours.';
    case 'connected':
      return 'On. Your bots write to you there, and you can answer.';
    case 'error':
      return `Not working: ${status.error ?? 'Telegram did not answer'}`;
    default:
      return 'Off.';
  }
}
