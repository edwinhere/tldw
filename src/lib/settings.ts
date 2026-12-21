import type { ProviderId, Settings } from './types';
import { PROVIDERS } from './types';

export const DEFAULT_SETTINGS: Settings = {
  provider: 'deepseek',
  model: 'deepseek-flash',
  language: 'en',
  maxTranscriptChars: 1_000_000,
  apiKeys: {},
  consentAcknowledged: {},
};

const STORAGE_KEY = 'settings';

function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);
}

export function sanitizeSettings(raw: unknown): Settings {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
  const provider = isProviderId(input.provider) ? input.provider : DEFAULT_SETTINGS.provider;
  const model =
    typeof input.model === 'string' && input.model.trim()
      ? input.model.trim()
      : DEFAULT_SETTINGS.model;
  const language =
    typeof input.language === 'string' && input.language.trim()
      ? input.language.trim()
      : DEFAULT_SETTINGS.language;
  const rawMax = Number(input.maxTranscriptChars);
  const maxTranscriptChars =
    Number.isFinite(rawMax) && rawMax > 0
      ? Math.min(5_000_000, Math.max(10_000, Math.round(rawMax)))
      : DEFAULT_SETTINGS.maxTranscriptChars;
  const apiKeys: Partial<Record<ProviderId, string>> = {};
  if (input.apiKeys && typeof input.apiKeys === 'object') {
    for (const key of PROVIDERS) {
      const value = input.apiKeys[key];
      if (typeof value === 'string' && value.trim()) apiKeys[key] = value.trim();
    }
  }
  const consentAcknowledged: Partial<Record<ProviderId, boolean>> = {};
  if (input.consentAcknowledged && typeof input.consentAcknowledged === 'object') {
    for (const key of PROVIDERS) {
      if (input.consentAcknowledged[key]) consentAcknowledged[key] = true;
    }
  }
  return {
    provider,
    model,
    language,
    maxTranscriptChars,
    apiKeys,
    consentAcknowledged,
  };
}

export async function loadSettings(): Promise<Settings> {
  const stored = await browser.storage.local.get(STORAGE_KEY);
  return sanitizeSettings(stored[STORAGE_KEY]);
}

export async function saveSettings(settings: Settings): Promise<Settings> {
  const sanitized = sanitizeSettings(settings);
  await browser.storage.local.set({ [STORAGE_KEY]: sanitized });
  return sanitized;
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const current = await loadSettings();
  return saveSettings({ ...current, ...patch });
}
