export type ProviderId = 'deepseek' | 'openai' | 'anthropic' | 'google-gemini' | 'ollama';

export const PROVIDERS: readonly ProviderId[] = [
  'deepseek',
  'openai',
  'anthropic',
  'google-gemini',
  'ollama',
];

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  'google-gemini': 'Google Gemini',
  ollama: 'Ollama',
};

export const CLOUD_PROVIDERS: Record<ProviderId, boolean> = {
  deepseek: true,
  openai: true,
  anthropic: true,
  'google-gemini': true,
  ollama: false,
};

export type Settings = {
  provider: ProviderId;
  model: string;
  language: string;
  maxTranscriptChars: number;
  apiKeys: Partial<Record<ProviderId, string>>;
  consentAcknowledged: Partial<Record<ProviderId, boolean>>;
};

export type Cue = {
  startMs: number;
  endMs: number;
  text: string;
};

export type Transcript = {
  videoId: string;
  title: string;
  author?: string;
  durationMs: number;
  requestedLanguage: string;
  language: string;
  trackKind: 'manual' | 'auto';
  cues: Cue[];
  warnings: string[];
  fetchedAt: number;
};

export type Chapter = {
  startMs: number;
  endMs: number;
  title: string;
  summary: string;
};

export type SummaryResult = {
  tldr: string;
  bullets: string[];
};

export type Citation = {
  startMs: number;
  endMs: number;
  quote?: string;
};

export type QaMessage = {
  role: 'user' | 'assistant';
  content: string;
  citations?: Citation[];
  createdAt: number;
};

export type Analysis = {
  key: string;
  videoId: string;
  language: string;
  provider: ProviderId;
  model: string;
  summary: SummaryResult;
  chapters: Chapter[];
  qa: QaMessage[];
  updatedAt: number;
};

export type VideoInfo = {
  videoId: string;
  title?: string;
  url: string;
};

export type ActiveVideoMessage =
  | { type: 'tldw:active-video'; video: VideoInfo | null; windowId?: number; tabId?: number }
  | { type: 'tldw:request-active-video'; windowId?: number };

export type SeekMessage = {
  type: 'tldw:seek';
  timeMs: number;
};

export type ContentFetchMessage = {
  type: 'tldw:fetch';
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

export type ContentFetchResult = {
  success: boolean;
  status?: number;
  statusText?: string;
  body?: string;
  error?: string;
};

export type ContentMessage =
  | { type: 'tldw:get-video' }
  | { type: 'tldw:video-changed'; video: VideoInfo | null }
  | ContentFetchMessage
  | SeekMessage;
