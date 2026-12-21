import { useEffect, useMemo, useState } from 'react';
import { getProviderModels } from '../lib/providers';
import { loadSettings, saveSettings } from '../lib/settings';
import { clearAllCache } from '../lib/storage';
import {
  CLOUD_PROVIDERS,
  PROVIDER_LABELS,
  PROVIDERS,
  type ProviderId,
  type Settings,
} from '../lib/types';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function OptionsApp() {
  const catalog = useMemo(() => getProviderModels(), []);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [provider, setProvider] = useState<ProviderId>('deepseek');
  const [model, setModel] = useState('deepseek-flash');
  const [language, setLanguage] = useState('en');
  const [maxChars, setMaxChars] = useState(1_000_000);
  const [apiKeys, setApiKeys] = useState<Partial<Record<ProviderId, string>>>({});
  const [consentAcknowledged, setConsentAcknowledged] = useState<Partial<Record<ProviderId, boolean>>>({});
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let disposed = false;
    void loadSettings().then((loaded) => {
      if (disposed) return;
      setSettings(loaded);
      setProvider(loaded.provider);
      setModel(loaded.model);
      setLanguage(loaded.language);
      setMaxChars(loaded.maxTranscriptChars);
      setApiKeys(loaded.apiKeys);
      setConsentAcknowledged(loaded.consentAcknowledged);
    });
    return () => {
      disposed = true;
    };
  }, []);

  const models = catalog[provider]?.models ?? [];
  const defaultModel = catalog[provider]?.defaultModel ?? '';
  const requiresKey = provider !== 'ollama';

  const handleProviderChange = (next: ProviderId) => {
    setProvider(next);
    setModel(catalog[next]?.defaultModel ?? model);
  };

  const handleSave = async () => {
    if (!settings) return;
    setError('');
    setStatus('');
    try {
      const cleanedKeys: Partial<Record<ProviderId, string>> = {};
      for (const key of PROVIDERS) {
        const value = apiKeys[key]?.trim();
        if (value) cleanedKeys[key] = value;
      }
      const saved = await saveSettings({
        provider,
        model: model.trim(),
        language: language.trim() || 'en',
        maxTranscriptChars: Number(maxChars),
        apiKeys: cleanedKeys,
        consentAcknowledged,
      });
      setSettings(saved);
      setProvider(saved.provider);
      setModel(saved.model);
      setLanguage(saved.language);
      setMaxChars(saved.maxTranscriptChars);
      setApiKeys(saved.apiKeys);
      setStatus('Settings saved in Firefox local extension storage.');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleResetConsent = async () => {
    if (!settings) return;
    setError('');
    setStatus('');
    try {
      const saved = await saveSettings({ ...settings, consentAcknowledged: {} });
      setSettings(saved);
      setConsentAcknowledged({});
      setStatus('Cloud provider consent reset. The sidebar will ask again before the next cloud analysis.');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleClearCache = async () => {
    setError('');
    setStatus('');
    try {
      await clearAllCache();
      setStatus('Cleared all cached transcripts and analyses.');
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  if (!settings) return <main className="options">Loading settings…</main>;

  return (
    <main className="options" data-testid="options-app">
      <div className="brand">
        <img
          className="logo"
          src="./icons/icon-48.png"
          alt="tldw logo"
          width={36}
          height={36}
        />
        <h1>tldw settings</h1>
      </div>
      <p className="muted">
        Keys are stored only in this Firefox profile (<code>storage.local</code>) and are never sent
        anywhere except the selected provider.
      </p>

      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSave();
        }}
      >
        <label>
          Provider
          <select
            value={provider}
            onChange={(event) => handleProviderChange(event.target.value as ProviderId)}
            data-testid="provider-select"
          >
            {PROVIDERS.map((id) => (
              <option key={id} value={id}>
                {PROVIDER_LABELS[id]}
                {id === 'deepseek' ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </label>

        <label>
          API key for {PROVIDER_LABELS[provider]}
          <input
            type="password"
            autoComplete="off"
            value={apiKeys[provider] ?? ''}
            onChange={(event) =>
              setApiKeys((current) => ({ ...current, [provider]: event.target.value }))
            }
            disabled={!requiresKey}
            placeholder={requiresKey ? `Enter ${PROVIDER_LABELS[provider]} API key` : 'Not required for Ollama'}
            data-testid="api-key-input"
          />
        </label>

        <label>
          Model
          <input
            list="tldw-model-list"
            value={model}
            onChange={(event) => setModel(event.target.value)}
            placeholder={defaultModel || 'Model ID'}
            data-testid="model-input"
          />
          <datalist id="tldw-model-list">
            {models.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <p className="hint">
          Model IDs come from the installed Ax catalog. Default for {PROVIDER_LABELS[provider]}:{' '}
          {defaultModel || 'custom (Ollama)'}. You can type a custom model ID.
        </p>

        <label>
          Subtitle language
          <input
            type="text"
            value={language}
            onChange={(event) => setLanguage(event.target.value)}
            placeholder="en"
            data-testid="language-input"
          />
        </label>
        <p className="hint">
          Manual track is preferred, then auto-generated for this language; if unavailable, the first
          manual track, then first auto track is used with a warning.
        </p>

        <label>
          Maximum transcript characters
          <input
            type="number"
            min={10_000}
            max={5_000_000}
            step={10_000}
            value={maxChars}
            onChange={(event) => setMaxChars(Number(event.target.value))}
            data-testid="max-chars-input"
          />
        </label>
        <p className="hint">
          Transcripts longer than this are refused before any LLM call. Shorter transcripts are
          chunked and summarized with map-reduce; no silent truncation.
        </p>

        <div className="actions">
          <button type="submit" data-testid="save-settings">
            Save settings
          </button>
          <button type="button" className="secondary" onClick={handleResetConsent}>
            Reset cloud consent
          </button>
          <button type="button" className="secondary" onClick={handleClearCache} data-testid="clear-cache">
            Clear cached transcripts/analyses
          </button>
        </div>
      </form>

      <section className="panel">
        <h2>Cloud provider consent</h2>
        <p className="muted">
          Before the first cloud analysis with a provider, the sidebar asks for confirmation. Current
          confirmations:
        </p>
        <ul className="consent-list">
          {PROVIDERS.filter((id) => CLOUD_PROVIDERS[id]).map((id) => (
            <li key={id}>
              {PROVIDER_LABELS[id]}: {consentAcknowledged[id] ? 'confirmed' : 'not confirmed'}
            </li>
          ))}
        </ul>
      </section>

      <section className="panel">
        <h2>Permissions requested</h2>
        <p className="muted">
          The extension requests access to youtube.com (for subtitle extraction and cookies/session
          authentication), the declared provider API hosts, and localhost Ollama. It never ships or
          logs API keys.
        </p>
      </section>

      {error && (
        <p className="banner error" role="alert" data-testid="options-error">
          {error}
        </p>
      )}
      {status && (
        <p className="banner notice" role="status" data-testid="options-status">
          {status}
        </p>
      )}
    </main>
  );
}
