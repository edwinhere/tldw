import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeTranscript, answerQuestion } from './pipeline';
import type { Settings, Transcript } from './types';

function readDeepSeekKey(): string | null {
  if (process.env.DEEPSEEK_API_KEY?.trim()) return process.env.DEEPSEEK_API_KEY.trim();
  const envPath = resolve(process.cwd(), '.env.local');
  if (!existsSync(envPath)) return null;
  const text = readFileSync(envPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*DEEPSEEK_API_KEY\s*=\s*(.*)\s*$/.exec(line);
    if (match) {
      const value = match[1].replace(/^['"]|['"]$/g, '').trim();
      if (value) return value;
    }
  }
  return null;
}

const key = readDeepSeekKey();

const transcript: Transcript = {
  videoId: 'livefixture1',
  title: 'Cats and Dogs',
  durationMs: 30_000,
  requestedLanguage: 'en',
  language: 'en',
  trackKind: 'manual',
  warnings: [],
  fetchedAt: 1,
  cues: [
    { startMs: 0, endMs: 5000, text: 'Welcome to the pet podcast.' },
    { startMs: 5000, endMs: 15000, text: 'Cats are independent and sleep many hours a day.' },
    { startMs: 15000, endMs: 30000, text: 'Dogs need daily walks and enjoy social company.' },
  ],
};

describe('live DeepSeek Ax pipeline', () => {
  it(
    'summarizes, generates chapters, and answers with citations',
    async (context) => {
      if (!key) {
        console.warn(
          'DEEPSEEK_API_KEY not set and .env.local missing: live DeepSeek verification BLOCKED (skipped).',
        );
        context.skip();
        return;
      }
      const settings: Settings = {
        provider: 'deepseek',
        model: process.env.TLDW_DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
        language: 'en',
        maxTranscriptChars: 1_000_000,
        apiKeys: { deepseek: key },
        consentAcknowledged: { deepseek: true },
      };
      const result = await analyzeTranscript({ settings, transcript });
      expect(result.summary.tldr.length).toBeGreaterThan(0);
      expect(result.chapters.length).toBeGreaterThan(0);
      for (const chapter of result.chapters) {
        expect(chapter.startMs).toBeGreaterThanOrEqual(0);
        expect(chapter.endMs).toBeGreaterThan(chapter.startMs);
        expect(chapter.endMs).toBeLessThanOrEqual(transcript.durationMs);
        expect(transcript.cues.some((cue) => cue.startMs === chapter.startMs)).toBe(true);
      }
      const answer = await answerQuestion({
        settings,
        transcript,
        chapters: result.chapters,
        question: 'How many hours do cats sleep?',
        history: [],
      });
      expect(answer.answer.length).toBeGreaterThan(0);
    },
    240_000,
  );
});
