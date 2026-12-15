import { useEffect, useState } from 'react';
import type { Settings } from '../../host/types';
import { CheckIcon, RefreshIcon } from './Icons';
import { LocalModels } from './LocalModels';

interface SetupProps {
  settings: Settings;
  onSave: (patch: Partial<Settings>) => Promise<void>;
  onDone: () => void;
}

interface Candidate {
  label: string;
  baseUrl: string;
  models: string[];
  /** What the server said about itself, when it says anything (llama.cpp does). */
  info?: { contextWindow?: number; nativeTools?: boolean };
}

// llama.cpp first: it is the one tested end to end on this build (Gemma 4 E4B, scripts/job.mts).
const KNOWN = [
  { label: 'llama.cpp', baseUrl: 'http://localhost:8080/v1', apiKey: '' },
  { label: 'Ollama', baseUrl: 'http://localhost:11434/v1', apiKey: 'ollama' },
  { label: 'LM Studio', baseUrl: 'http://localhost:1234/v1', apiKey: 'lm-studio' },
];

/** Below this a local server cannot hold even the compact prompt plus a few tool results. */
const MIN_WINDOW = 8192;

const CLOUD = [
  { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' },
  { label: 'x.ai', baseUrl: 'https://api.x.ai/v1' },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
];

/** First run: find a model server before the user meets their first bot. */
export function Setup({ settings, onSave, onDone }: SetupProps) {
  const [scanning, setScanning] = useState(true);
  const [found, setFound] = useState<Candidate[]>([]);
  const [choice, setChoice] = useState<{ baseUrl: string; apiKey: string; model: string } | null>(null);
  const [manual, setManual] = useState({ baseUrl: '', apiKey: '', model: '' });
  /** What a hosted service says it has. A name written into Halo is out of date by the next release. */
  const [answer, setAnswer] = useState<{ from: string; models: string[]; error?: string }>({ from: '', models: [] });
  // Another service's list, or its complaint about the key, says nothing about this one.
  const { models: offered, error: refused } = answer.from === manual.baseUrl ? answer : { models: [], error: '' };
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string>('');

  const scan = async () => {
    setScanning(true);
    // A launcher's port counts too: the model may have been started from its own window.
    const { launchers } = await window.halo.localModels();
    const known = new Set(KNOWN.map((server) => Number(new URL(server.baseUrl).port)));
    const ports = [...new Set(launchers.map((l) => l.port))].filter((port) => !known.has(port)).map((port) => ({ label: 'llama.cpp', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '' }));
    const asked = await Promise.all(
      [...KNOWN, ...ports].map(async (server): Promise<Candidate[]> => {
        const models = await window.halo.probeProvider(server.baseUrl, server.apiKey);
        if (!Array.isArray(models) || models.length === 0) return [];
        const info = await window.halo.serverInfo(server.baseUrl).catch(() => undefined);
        return [{ label: server.label, baseUrl: server.baseUrl, models, ...(info ? { info } : {}) }];
      }),
    );
    const hits = asked.flat();
    setFound(hits);
    setScanning(false);
    const first = hits[0];
    if (first) {
      const preferred =
        first.models.find((m) => /qwen|llama|mistral|gemma|grok|gpt|claude/i.test(m) && !/embed|bge|nomic/i.test(m)) ?? first.models[0]!;
      setChoice({ baseUrl: first.baseUrl, apiKey: KNOWN.find((k) => k.baseUrl === first.baseUrl)?.apiKey ?? '', model: preferred });
    }
  };

  useEffect(() => {
    void scan();
    // One started from here is the one that will be used.
    return window.halo.onEvent((event) => {
      if (event.type === 'settings' && event.settings.provider.model) {
        const { baseUrl, apiKey, model } = event.settings.provider;
        setManual({ baseUrl: '', apiKey: '', model: '' });
        setChoice({ baseUrl, apiKey, model });
        setFound((cur) => [{ label: 'Started here', baseUrl, models: [model] }, ...cur.filter((c) => c.baseUrl !== baseUrl)]);
      }
    });
  }, []);

  const finish = async (provider: { baseUrl: string; apiKey: string; model: string }) => {
    setTesting(true);
    setTestResult('');
    const models = await window.halo.probeProvider(provider.baseUrl, provider.apiKey);
    if (!Array.isArray(models)) {
      setTesting(false);
      setTestResult(models.error);
      return;
    }
    await onSave({
      provider: { ...settings.provider, baseUrl: provider.baseUrl, apiKey: provider.apiKey, model: provider.model },
      onboarded: true,
    });
    setTesting(false);
    onDone();
  };

  return (
    <div className="setup">
      <div className="setup__card">
        <h1>Set up Halo Bot</h1>
        <p className="setup__lead">
          Your bots need a model to think with. It can run on this computer, where nothing leaves it, or on a hosted
          service. You can change this later in Settings.
        </p>

        <div className="section-header">
          <span className="section-label">On this machine</span>
          <button className="icon-button" onClick={() => void scan()} aria-label="Rescan">
            <RefreshIcon />
          </button>
        </div>

        {found.map((candidate) => (
          <div className="card setup__server" key={candidate.baseUrl}>
            <div className="setting-row" style={{ borderBottom: 'none' }}>
              <div className="setting-row__text">
                <div>
                  {candidate.label} <span className="setting-row__desc">· running{candidate.models.length > 1 ? ` · ${candidate.models.length} models` : ''}</span>
                </div>
                <div className="setting-row__desc">
                  {candidate.baseUrl}
                  {candidate.info?.contextWindow ? ` · ${candidate.info.contextWindow}-token window` : ''}
                  {candidate.info?.nativeTools === false ? ' · no tool template, calls go through the text protocol' : ''}
                </div>
                {candidate.info?.contextWindow !== undefined && candidate.info.contextWindow < MIN_WINDOW && (
                  <div className="setting-row__desc" style={{ color: 'var(--text-danger)' }}>
                    A {candidate.info.contextWindow}-token window is too small for a bot. Restart the server with -c 16384.
                  </div>
                )}
              </div>
              <select
                className="input"
                style={{ width: 220 }}
                value={choice?.baseUrl === candidate.baseUrl ? choice.model : ''}
                onChange={(e) =>
                  setChoice({
                    baseUrl: candidate.baseUrl,
                    apiKey: KNOWN.find((k) => k.baseUrl === candidate.baseUrl)?.apiKey ?? '',
                    model: e.target.value,
                  })
                }
              >
                <option value="">Pick a model…</option>
                {candidate.models.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ))}

        <LocalModels settings={settings} onSave={onSave} />

        {scanning && <p className="empty-note">Looking for a model server that is already running…</p>}
        {!scanning && found.length === 0 && <p className="empty-note">No model server is running. Start one above, or open Ollama or LM Studio and look again.</p>}

        <div className="section-label" style={{ marginTop: 20 }}>Hosted</div>
        <div className="setup__cloud">
          {CLOUD.map((server) => (
            <button
              key={server.baseUrl}
              className="btn"
              data-variant={manual.baseUrl === server.baseUrl ? 'primary' : undefined}
              // Clicked again it closes, and the model found on this computer is the choice again.
              onClick={() => {
                setTestResult('');
                setManual(manual.baseUrl === server.baseUrl ? { baseUrl: '', apiKey: '', model: '' } : { baseUrl: server.baseUrl, apiKey: '', model: '' });
              }}
            >
              {server.label}
            </button>
          ))}
        </div>

        {manual.baseUrl && (
          <div className="card" style={{ marginTop: 12 }}>
            <div className="field">
              <label>Base URL</label>
              <input className="input" value={manual.baseUrl} onChange={(e) => setManual({ ...manual, baseUrl: e.target.value })} />
            </div>
            <div className="field">
              <label>API key</label>
              <input
                className="input"
                type="password"
                value={manual.apiKey}
                placeholder="paste your key"
                onChange={(e) => setManual({ ...manual, apiKey: e.target.value })}
                onBlur={() => {
                  if (manual.apiKey.trim()) void window.halo.probeProvider(manual.baseUrl, manual.apiKey.trim()).then((list) => setAnswer({ from: manual.baseUrl, ...(Array.isArray(list) ? { models: list } : { models: [], error: list.error }) }));
                }}
              />
            </div>
            <div className="field">
              <label>Model</label>
              <input
                className="input"
                value={manual.model}
                list="halo-hosted-models"
                placeholder={offered.length ? `choose from ${offered.length}, or type its name` : 'the list comes once the key is in'}
                onChange={(e) => setManual({ ...manual, model: e.target.value })}
              />
              <datalist id="halo-hosted-models">
                {offered.map((model) => (
                  <option key={model} value={model} />
                ))}
              </datalist>
            </div>
          </div>
        )}

        {(testResult || refused) && <p className="setup__error">{testResult || refused}</p>}

        <div className="setup__actions">
          <button
            className="btn"
            data-variant="primary"
            disabled={testing || !(manual.baseUrl ? manual.model.trim() : choice?.model)}
            onClick={() => void finish(manual.baseUrl ? manual : choice!)}
          >
            {testing ? 'Checking…' : (
              <>
                <CheckIcon size={13} /> Use this model
              </>
            )}
          </button>
          <button className="btn" onClick={() => void onSave({ onboarded: true }).then(onDone)}>
            Skip for now
          </button>
        </div>
      </div>
    </div>
  );
}
