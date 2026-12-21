import { AxMockAIService } from '@ax-llm/ax';
import { describe, expect, it, vi } from 'vitest';
import {
  analyzeTranscript,
  answerQuestion,
  TranscriptTooLongError,
} from './pipeline';
import {
  chunkTranscript,
  formatTimestamp,
  getCuesInRange,
  searchCues,
  validateAndNormalizeChapters,
  validateAndNormalizeCitations,
  TranscriptValidationError,
} from './transcript';
import type { Settings, Transcript } from './types';

const transcript: Transcript = {
  videoId: 'fixture1234',
  title: 'Cats and Dogs',
  author: 'Tester',
  durationMs: 10_000,
  requestedLanguage: 'en',
  language: 'en',
  trackKind: 'manual',
  warnings: [],
  fetchedAt: 1,
  cues: [
    { startMs: 0, endMs: 2000, text: 'Hello and welcome to the show.' },
    { startMs: 2000, endMs: 5000, text: 'Today we talk about cats and dogs.' },
    { startMs: 5000, endMs: 10_000, text: 'Thanks for watching, goodbye.' },
  ],
};

const settings: Settings = {
  provider: 'deepseek',
  model: 'deepseek-flash',
  language: 'en',
  maxTranscriptChars: 1_000_000,
  apiKeys: { deepseek: 'test-key' },
  consentAcknowledged: {},
};

type MinimalRequest = {
  chatPrompt: Array<{ role: string; content?: unknown }>;
  functions?: Array<{ name?: string }>;
};

function promptOf(req: unknown): string {
  const request = req as MinimalRequest;
  return request.chatPrompt
    .map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')))
    .join('\n');
}

function functionNames(req: unknown): string[] {
  const request = req as MinimalRequest;
  return (request.functions ?? []).map((fn) => fn.name ?? '');
}

function contentResponse(content: string) {
  return { results: [{ index: 0, content }] };
}

function functionCallResponse(name: string, params: unknown) {
  return {
    results: [
      {
        index: 0,
        content: '',
        functionCalls: [
          {
            id: `call-${name}`,
            type: 'function' as const,
            function: { name, params },
          },
        ],
      },
    ],
  };
}

function mockService(
  handler: (req: unknown, callIndex: number) => unknown,
  options?: { functions?: boolean; streaming?: boolean },
) {
  let calls = 0;
  return new AxMockAIService<string>({
    features: {
      functions: options?.functions ?? true,
      streaming: options?.streaming ?? true,
      structuredOutputs: false,
    },
    chatResponse: async (req) => {
      calls += 1;
      return handler(req, calls) as never;
    },
  });
}

describe('transcript helpers', () => {
  it('formats timestamps, chunks, and searches cues', () => {
    expect(formatTimestamp(3_723_456)).toBe('01:02:03');
    expect(formatTimestamp(3_723_456, true)).toBe('01:02:03.456');
    const longCues = Array.from({ length: 10 }, (_, index) => ({
      startMs: index * 1000,
      endMs: index * 1000 + 900,
      text: `Cue ${index} ${'filler '.repeat(40)}`,
    }));
    const chunks = chunkTranscript(longCues, 1000);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].startMs).toBe(0);
    expect(chunks[chunks.length - 1].endMs).toBe(9900);
    const hits = searchCues(transcript.cues, 'cats dogs', 5);
    expect(hits[0].startMs).toBe(2000);
    expect(getCuesInRange(transcript.cues, 1000, 4000).cues).toHaveLength(2);
  });

  it('validates and snaps chapters against cue starts', () => {
    const chapters = validateAndNormalizeChapters(
      [
        { startMs: 500, endMs: 5000, title: 'Intro', summary: 'Start' },
        { startMs: 5200, endMs: 10_000, title: 'Outro', summary: 'End' },
      ],
      transcript,
    );
    expect(chapters).toEqual([
      { startMs: 0, endMs: 5000, title: 'Intro', summary: 'Start' },
      { startMs: 5000, endMs: 10_000, title: 'Outro', summary: 'End' },
    ]);
    expect(() =>
      validateAndNormalizeChapters([{ startMs: 8000, endMs: 9000, title: 'Bad', summary: '' }], transcript),
    ).toThrow(TranscriptValidationError);
    expect(() => validateAndNormalizeChapters([], transcript)).toThrow(/no chapters/);
  });

  it('filters and normalizes citations', () => {
    const citations = validateAndNormalizeCitations(
      [
        { startMs: 2100, endMs: 4500, quote: 'cats and dogs' },
        { startMs: 9999, endMs: 10_000, quote: 'invalid' },
        { startMs: 2100, endMs: 4500, quote: 'duplicate' },
      ],
      transcript,
    );
    expect(citations).toEqual([{ startMs: 2000, endMs: 4500, quote: 'cats and dogs' }]);
  });
});

describe('analyzeTranscript with mocked Ax service', () => {
  it('streams a single-chunk summary and runs the chapter agent with tools', async () => {
    let chapterToolCalls = 0;
    const service = mockService((req) => {
      const prompt = promptOf(req);
      const names = functionNames(req);
      if (prompt.includes('Transcript Chunk')) {
        return contentResponse('conciseSummary: The hosts greet viewers and discuss pets.\nkeyPoints:\n- greeting\n- cats and dogs');
      }
      if (names.includes('searchTranscript')) {
        chapterToolCalls += 1;
        if (chapterToolCalls === 1) {
          return functionCallResponse('searchTranscript', { query: 'cats' });
        }
        if (chapterToolCalls === 2) {
          return functionCallResponse('getCues', { startMs: 0, endMs: 10_000 });
        }
        return contentResponse(
          'chapters: [{"startMs": 0, "endMs": 5000, "title": "Intro", "summary": "Greeting"}, {"startMs": 5000, "endMs": 10000, "title": "Outro", "summary": "Goodbye"}]\n',
        );
      }
      throw new Error(`unexpected prompt: ${prompt.slice(0, 200)}`);
    });

    const progress: string[] = [];
    const deltas: string[] = [];
    const result = await analyzeTranscript({
      settings,
      transcript,
      aiService: service,
      callbacks: {
        onProgress: (event) => progress.push(event.message),
        onSummaryDelta: (text) => deltas.push(text),
      },
    });
    expect(result.summary.tldr).toBe('The hosts greet viewers and discuss pets.');
    expect(result.summary.bullets).toEqual(['greeting', 'cats and dogs']);
    expect(result.chapters).toEqual([
      { startMs: 0, endMs: 5000, title: 'Intro', summary: 'Greeting' },
      { startMs: 5000, endMs: 10_000, title: 'Outro', summary: 'Goodbye' },
    ]);
    expect(deltas.length).toBeGreaterThan(0);
    expect(progress.some((line) => line.includes('searchTranscript'))).toBe(true);
    expect(chapterToolCalls).toBe(3);
  });

  it('uses map-reduce for multi-chunk transcripts', async () => {
    const longCues = Array.from({ length: 20 }, (_, index) => ({
      startMs: index * 10_000,
      endMs: index * 10_000 + 9_000,
      text: `Section ${index} ${'word '.repeat(400)}`,
    }));
    const longTranscript: Transcript = {
      ...transcript,
      videoId: 'longvideo12',
      durationMs: 200_000,
      cues: longCues,
    };
    let mapCalls = 0;
    const service = mockService((req) => {
      const prompt = promptOf(req);
      if (prompt.includes('Chunk Summaries')) {
        return contentResponse('overviewSummary: Combined summary.\nkeyBullets:\n- one\n- two');
      }
      if (prompt.includes('Transcript Chunk')) {
        mapCalls += 1;
        return contentResponse(`conciseSummary: Section summary ${mapCalls}.\nkeyPoints:\n- point ${mapCalls}`);
      }
      const names = functionNames(req);
      if (names.includes('searchTranscript')) {
        return contentResponse(
          'chapters: [{"startMs": 0, "endMs": 100000, "title": "First Half", "summary": "A"}, {"startMs": 100000, "endMs": 200000, "title": "Second Half", "summary": "B"}]\n',
        );
      }
      throw new Error('unexpected long transcript prompt');
    });
    const result = await analyzeTranscript({
      settings: { ...settings, maxTranscriptChars: 5_000_000 },
      transcript: longTranscript,
      aiService: service,
    });
    expect(mapCalls).toBeGreaterThan(1);
    expect(result.summary.tldr).toBe('Combined summary.');
    expect(result.summary.bullets).toEqual(['one', 'two']);
    expect(result.chapters).toHaveLength(2);
  });

  it('retries chapter generation once after validation failure, then throws if still invalid', async () => {
    let attempts = 0;
    const service = mockService((req) => {
      const prompt = promptOf(req);
      if (prompt.includes('Transcript Chunk')) {
        return contentResponse('conciseSummary: Short.\nkeyPoints:\n- one');
      }
      attempts += 1;
      if (attempts === 1) {
        return contentResponse(
          'chapters: [{"startMs": 8000, "endMs": 9000, "title": "Bad", "summary": "Off-grid"}]\n',
        );
      }
      return contentResponse(
        'chapters: [{"startMs": 0, "endMs": 5000, "title": "Fixed", "summary": "Grounded"}]\n',
      );
    });
    const result = await analyzeTranscript({ settings, transcript, aiService: service });
    expect(attempts).toBe(2);
    expect(result.chapters[0].title).toBe('Fixed');
    expect(result.chapters[0].startMs).toBe(0);

    const alwaysBad = mockService((req) => {
      const prompt = promptOf(req);
      if (prompt.includes('Transcript Chunk')) {
        return contentResponse('conciseSummary: Short.\nkeyPoints:\n- one');
      }
      return contentResponse(
        'chapters: [{"startMs": 8000, "endMs": 9000, "title": "Bad", "summary": "Off-grid"}]\n',
      );
    });
    await expect(
      analyzeTranscript({ settings, transcript, aiService: alwaysBad }),
    ).rejects.toThrow(/failed validation after retry/);
  });

  it('refuses transcripts above the configured character limit without calling the model', async () => {
    const spy = vi.fn();
    const service = mockService((req) => {
      spy(req);
      return contentResponse('unexpected');
    });
    await expect(
      analyzeTranscript({
        settings: { ...settings, maxTranscriptChars: 50 },
        transcript,
        aiService: service,
      }),
    ).rejects.toThrow(TranscriptTooLongError);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('answerQuestion with mocked Ax service', () => {
  it('uses transcript tools, seeks with clamping, and normalizes citations', async () => {
    const seek = vi.fn(async (timeMs: number) => ({ ok: true, appliedMs: timeMs }));
    let step = 0;
    const service = mockService((req) => {
      const names = functionNames(req);
      if (!names.includes('seekVideo')) throw new Error('Q&A agent should have seekVideo tool');
      step += 1;
      if (step === 1) return functionCallResponse('searchTranscript', { query: 'cats' });
      if (step === 2) return functionCallResponse('getCues', { startMs: 0, endMs: 6000 });
      if (step === 3) return functionCallResponse('seekVideo', { timeMs: 50_000 });
      return contentResponse(
        'answerText: Cats are discussed at 00:00:02.\ncitations: [{"startMs": 2100, "endMs": 4500, "quote": "cats and dogs"}]\n',
      );
    });
    const result = await answerQuestion({
      settings,
      transcript,
      chapters: [{ startMs: 0, endMs: 10_000, title: 'All', summary: '' }],
      question: 'Where are cats discussed?',
      history: [],
      aiService: service,
      seek,
    });
    expect(result.answer).toContain('Cats are discussed');
    expect(result.citations).toEqual([{ startMs: 2000, endMs: 4500, quote: 'cats and dogs' }]);
    expect(seek).toHaveBeenCalledTimes(1);
    expect(seek).toHaveBeenCalledWith(10_000);
  });

  it('refuses when transcript exceeds the cap', async () => {
    const spy = vi.fn();
    const service = mockService((req) => {
      spy(req);
      return contentResponse('unexpected');
    });
    await expect(
      answerQuestion({
        settings: { ...settings, maxTranscriptChars: 50 },
        transcript,
        chapters: [],
        question: 'What?',
        history: [],
        aiService: service,
      }),
    ).rejects.toThrow(TranscriptTooLongError);
    expect(spy).not.toHaveBeenCalled();
  });
});
