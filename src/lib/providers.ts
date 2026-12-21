import { ai, axGetSupportedAIModels } from '@ax-llm/ax';
import type { AxAIService } from '@ax-llm/ax';
import type { ProviderId, Settings } from './types';
import { PROVIDERS } from './types';

export type ProviderModels = {
  provider: ProviderId;
  defaultModel: string;
  models: string[];
};

const fallbackDefaults: Record<ProviderId, string> = {
  deepseek: 'deepseek-flash',
  openai: 'gpt-6-luna',
  anthropic: 'claude-haiku-5-5',
  'google-gemini': 'gemini-3.8-flash',
  ollama: 'qwen3.5:4b',
};

export function getProviderModels(): Record<ProviderId, ProviderModels> {
  const catalog = axGetSupportedAIModels();
  const result = {} as Record<ProviderId, ProviderModels>;
  for (const provider of PROVIDERS) {
    const entry = catalog.find((item) => item.name === provider);
    const names: string[] = [];
    for (const model of entry?.models ?? []) {
      const name = typeof model === 'string' ? model : model.name;
      if (!name || /embed/i.test(name)) continue;
      if (typeof model !== 'string' && model.type && model.type !== 'text') continue;
      if (!names.includes(name)) names.push(name);
    }
    const defaultModel =
      entry?.defaultModel && !/embed/i.test(entry.defaultModel)
        ? entry.defaultModel
        : names[0] ?? fallbackDefaults[provider];
    if (!defaultModel) continue;
    if (!names.includes(defaultModel)) names.unshift(defaultModel);
    else names.sort((a, b) => (a === defaultModel ? -1 : b === defaultModel ? 1 : a.localeCompare(b)));
    result[provider] = {
      provider,
      defaultModel,
      models: names,
    };
  }
  return result;
}

export function createAiService(
  settings: Pick<Settings, 'provider' | 'model' | 'apiKeys'>,
  fetchImpl?: typeof fetch,
): AxAIService {
  const apiKey = settings.provider === 'ollama' ? undefined : settings.apiKeys[settings.provider];
  if (settings.provider !== 'ollama' && !apiKey) {
    throw new Error(`No API key configured for ${settings.provider}`);
  }
  const args = {
    name: settings.provider,
    apiKey,
    config: { model: settings.model },
    options: {
      timeout: 300_000,
      // Ax's DeepSeek profile defaults to reasoning_effort=max, which can
      // consume the entire max_tokens budget and return finish_reason=length
      // with empty content. Disable thinking for our bounded tasks.
      ...(settings.provider === 'deepseek' ? { thinkingTokenBudget: 'none' as const } : {}),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    },
  };
  return ai(args as Parameters<typeof ai>[0]) as AxAIService;
}
