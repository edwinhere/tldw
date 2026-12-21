import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { sanitizeSettings } from './settings';
import {
  analysisCacheKey,
  clearAllCache,
  clearVideoCache,
  getAnalysis,
  getTranscript,
  putAnalysis,
  putTranscript,
  transcriptCacheKey,
} from './storage';
import type { Analysis, Transcript } from './types';

const transcript: Transcript = {
  videoId: 'vid12345678',
  title: 'Test',
  durationMs: 1000,
  requestedLanguage: 'en',
  language: 'en',
  trackKind: 'auto',
  cues: [{ startMs: 0, endMs: 1000, text: 'hello' }],
  warnings: [],
  fetchedAt: 1,
};

const analysis: Analysis = {
  key: analysisCacheKey('vid12345678', 'en', 'deepseek', 'deepseek-flash'),
  videoId: 'vid12345678',
  language: 'en',
  provider: 'deepseek',
  model: 'deepseek-flash',
  summary: { tldr: 'hi', bullets: ['one'] },
  chapters: [{ startMs: 0, endMs: 1000, title: 'Intro', summary: '' }],
  qa: [],
  updatedAt: 2,
};

describe('settings sanitization', () => {
  it('merges defaults and clamps values', () => {
    expect(sanitizeSettings(null)).toMatchObject({
      provider: 'deepseek',
      model: 'deepseek-flash',
      language: 'en',
      maxTranscriptChars: 1_000_000,
    });
    const cleaned = sanitizeSettings({
      provider: 'openai',
      model: '  gpt-6-luna ',
      language: ' fr ',
      maxTranscriptChars: 1,
      apiKeys: { openai: 'secret', unknown: 'x' },
      consentAcknowledged: { openai: true, unknown: true },
    });
    expect(cleaned.provider).toBe('openai');
    expect(cleaned.model).toBe('gpt-6-luna');
    expect(cleaned.language).toBe('fr');
    expect(cleaned.maxTranscriptChars).toBe(10_000);
    expect(cleaned.apiKeys).toEqual({ openai: 'secret' });
    expect(cleaned.consentAcknowledged).toEqual({ openai: true });
  });
});

describe('IndexedDB cache', () => {
  it('stores and retrieves transcripts and analyses and clears by video', async () => {
    await clearAllCache();
    await putTranscript(transcript);
    expect(await getTranscript('vid12345678', 'EN')).toEqual(transcript);
    expect(transcriptCacheKey('vid12345678', 'EN')).toBe('vid12345678:en');
    await putAnalysis(analysis);
    expect(await getAnalysis(analysis.key)).toEqual(analysis);

    await clearVideoCache('vid12345678');
    expect(await getTranscript('vid12345678', 'en')).toBeUndefined();
    expect(await getAnalysis(analysis.key)).toBeUndefined();
  });
});
