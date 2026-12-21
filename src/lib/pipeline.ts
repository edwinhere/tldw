import { ax } from '@ax-llm/ax';
import type { AxAIService, AxFunction } from '@ax-llm/ax';
import { createAiService } from './providers';
import {
  buildTranscriptText,
  chunkTranscript,
  formatTimestamp,
  getCuesInRange,
  searchCues,
  TranscriptValidationError,
  validateAndNormalizeChapters,
  validateAndNormalizeCitations,
} from './transcript';
import type {
  Chapter,
  Citation,
  QaMessage,
  Settings,
  SummaryResult,
  Transcript,
} from './types';

export class TranscriptTooLongError extends Error {
  constructor(actualChars: number, limitChars: number) {
    super(
      `Transcript is ${actualChars.toLocaleString()} characters, above the configured limit of ${limitChars.toLocaleString()} characters. Increase the limit in extension settings or choose a shorter video.`,
    );
    this.name = 'TranscriptTooLongError';
  }
}

export type ProgressEvent = {
  stage: 'summary' | 'chapters' | 'qa';
  message: string;
  current?: number;
  total?: number;
};

export type PipelineCallbacks = {
  onProgress?: (event: ProgressEvent) => void;
  onSummaryDelta?: (summaryText: string) => void;
};

export type SeekResult = { ok: boolean; appliedMs?: number; message?: string };

export type AnalyzeOptions = {
  settings: Settings;
  transcript: Transcript;
  aiService?: AxAIService;
  callbacks?: PipelineCallbacks;
  abortSignal?: AbortSignal;
};

export type AnalyzeResult = {
  summary: SummaryResult;
  chapters: Chapter[];
};

export type AskOptions = {
  settings: Settings;
  transcript: Transcript;
  chapters: Chapter[];
  question: string;
  history: QaMessage[];
  aiService?: AxAIService;
  seek?: (timeMs: number) => Promise<SeekResult>;
  callbacks?: PipelineCallbacks;
  abortSignal?: AbortSignal;
};

export type AskResult = {
  answer: string;
  citations: Citation[];
};

const SUMMARY_CHUNK_PROGRAM = 'transcriptChunk:string, chunkLabel:string -> conciseSummary:string, keyPoints:string[]';
const SUMMARY_REDUCE_PROGRAM = 'chunkSummaries:string -> overviewSummary:string, keyBullets:string[]';
const CHAPTER_PROGRAM =
  'chapterTask:string, videoTitle:string, videoDuration:string -> chapters:object{ startMs:number, endMs:number, title:string, summary:string }[]';
const QA_PROGRAM =
  'questionText:string, videoTitle:string, videoDuration:string, conversationHistory:string -> answerText:string, citations:object{ startMs:number, endMs:number, quote?:string }[]';

const SUMMARY_CHUNK_INSTRUCTION =
  'Summarize the provided transcript chunk in 2-4 faithful sentences (conciseSummary) and list 3-6 key points (keyPoints). Do not invent facts that are not in the transcript.';
const SUMMARY_REDUCE_INSTRUCTION =
  'Combine the provided section summaries into a concise overall summary (overviewSummary) and 4-8 key bullets (keyBullets). Keep it faithful to the section summaries and avoid repetition.';
const CHAPTER_INSTRUCTION = `You create accurate timestamped chapters for a YouTube video using the provided transcript tools.
Rules:
- You are given an overview: per-section summaries and a sampled timestamped outline covering the whole video. Outline timestamps are exact caption cue startMs values.
- Use the overview to choose chapter topics. Use searchTranscript and getCues for details or to confirm a cue boundary when needed, but do not dump the whole transcript.
- Be efficient: use at most 8 tool calls total. If you call getCues, request a narrow range (or set maxChars) rather than the entire video.
- Return 4-15 chapters covering the whole video in chronological order.
- Each chapter startMs must be an exact caption cue startMs (from the outline or returned by getCues/searchTranscript). endMs must be the next chapter startMs, or the video duration for the last chapter.
- Do not invent timestamps.
- title: short (2-8 words). summary: 1-2 sentences.
- After enough evidence, immediately return the chapters array without making more tool calls.`;
const QA_INSTRUCTION = `You answer questions about a YouTube video using only the transcript.
Rules:
- Use searchTranscript and getCues to find relevant captions before answering. Use getVideoMetadata for video facts and getChapters for the chapter list.
- Ground every claim in the transcript. If the answer is not in the transcript, say you could not find it.
- citations: return 0-5 citations. Each startMs must exactly match a caption cue startMs returned by a tool, and quote should be a short excerpt from that cue. Use empty array if there is nothing to cite.
- If the user asks to seek, jump, or play a moment, call seekVideo with the cue's startMs.
- Use conversationHistory for follow-up context. Keep answerText concise and directly answer the question.`;

function assertTranscriptWithinLimit(transcript: Transcript, settings: Settings): string {
  const text = buildTranscriptText(transcript.cues);
  if (text.length > settings.maxTranscriptChars) {
    throw new TranscriptTooLongError(text.length, settings.maxTranscriptChars);
  }
  return text;
}

function makeTools(
  transcript: Transcript,
  chapters: Chapter[],
  seek?: (timeMs: number) => Promise<SeekResult>,
  includeExtras = true,
  toolBudget?: number,
): AxFunction[] {
  let toolCalls = 0;
  const withinBudget = (): boolean => {
    if (toolBudget === undefined) return true;
    if (toolCalls >= toolBudget) return false;
    toolCalls += 1;
    return true;
  };
  const budgetError = {
    error: 'Tool call budget reached. Stop calling tools and return the answer using the evidence already gathered.',
  };
  const tools: AxFunction[] = [
    {
      name: 'searchTranscript',
      description:
        'Search the full caption transcript for a keyword or phrase. Returns matching cues with exact startMs/endMs timestamps.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keyword or phrase to find in the transcript' },
          limit: { type: 'number', description: 'Maximum results (default 8, max 20)' },
        },
        required: ['query'],
      },
      func: async (args?: unknown) => {
        if (!withinBudget()) return budgetError;
        const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        const query = typeof record.query === 'string' ? record.query : '';
        const limit = Math.max(1, Math.min(20, Math.round(Number(record.limit) || 8)));
        const results = searchCues(transcript.cues, query, limit).map((item) => ({
          cueIndex: item.cueIndex,
          startMs: item.startMs,
          endMs: item.endMs,
          start: formatTimestamp(item.startMs),
          end: formatTimestamp(item.endMs),
          text: item.text,
          score: Number(item.score.toFixed(2)),
        }));
        return { query, results };
      },
    },
    {
      name: 'getCues',
      description:
        'Get caption cues in a time range (milliseconds). Returns exact cue timestamps and text; truncated=true means narrow the range.',
      parameters: {
        type: 'object',
        properties: {
          startMs: { type: 'number', description: 'Range start in milliseconds' },
          endMs: { type: 'number', description: 'Range end in milliseconds' },
          maxChars: {
            type: 'number',
            description: 'Maximum characters of cues to return (default 24000, max 60000)',
          },
        },
        required: ['startMs', 'endMs'],
      },
      func: async (args?: unknown) => {
        if (!withinBudget()) return budgetError;
        const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        const startMs = Number(record.startMs);
        const endMs = Number(record.endMs);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
          return { error: 'startMs and endMs must be finite numbers' };
        }
        const maxChars = Math.max(
          2_000,
          Math.min(60_000, Math.round(Number(record.maxChars) || 24_000)),
        );
        return getCuesInRange(transcript.cues, startMs, endMs, maxChars);
      },
    },
  ];
  if (includeExtras) {
    tools.push(
      {
        name: 'getChapters',
        description: 'Return the current timestamped chapter list for the video.',
        parameters: { type: 'object', properties: {} },
        func: async () => {
          if (!withinBudget()) return budgetError;
          return { chapters };
        },
      },
      {
        name: 'getVideoMetadata',
        description: 'Return video title, duration, language, and caption track kind.',
        parameters: { type: 'object', properties: {} },
        func: async () => {
          if (!withinBudget()) return budgetError;
          return {
            videoId: transcript.videoId,
            title: transcript.title,
            author: transcript.author,
            durationMs: transcript.durationMs,
            duration: formatTimestamp(transcript.durationMs),
            language: transcript.language,
            trackKind: transcript.trackKind,
            cueCount: transcript.cues.length,
          };
        },
      },
    );
  }
  if (includeExtras && seek) {
    tools.push({
      name: 'seekVideo',
      description: 'Move the active YouTube player to a timestamp in milliseconds.',
      parameters: {
        type: 'object',
        properties: {
          timeMs: { type: 'number', description: 'Timestamp to seek to, in milliseconds' },
        },
        required: ['timeMs'],
      },
      func: async (args?: unknown) => {
        if (!withinBudget()) return budgetError;
        const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        const raw = Number(record.timeMs);
        if (!Number.isFinite(raw)) return { ok: false, error: 'timeMs must be a finite number' };
        const max = Math.max(0, transcript.durationMs || 0);
        const clamped = Math.min(Math.max(0, Math.round(raw)), max || Math.round(raw));
        const result = await seek(clamped);
        return {
          ok: result.ok,
          appliedMs: result.appliedMs ?? clamped,
          message: result.message,
        };
      },
    });
  }
  return tools;
}

async function consumeSummaryStream(
  stream: AsyncIterable<{ delta?: Record<string, unknown>; partial?: Record<string, unknown> }>,
  summaryField: string,
  bulletsField: string,
  onSummaryDelta?: (text: string) => void,
): Promise<{ summary: string; bullets: string[] }> {
  let accumulated = '';
  let streamedBullets: string[] = [];
  let latestPartial: Record<string, unknown> | undefined;
  for await (const item of stream) {
    const deltaValue = item.delta?.[summaryField];
    if (typeof deltaValue === 'string' && deltaValue) {
      accumulated += deltaValue;
      onSummaryDelta?.(accumulated);
    }
    const deltaBullets = item.delta?.[bulletsField];
    if (Array.isArray(deltaBullets)) {
      streamedBullets = deltaBullets.filter((entry): entry is string => typeof entry === 'string');
    }
    if (item.partial) latestPartial = item.partial;
  }
  const partialSummary = latestPartial?.[summaryField];
  const summary = typeof partialSummary === 'string' && partialSummary ? partialSummary : accumulated;
  const rawBullets = latestPartial?.[bulletsField] ?? streamedBullets;
  let bullets: string[] = [];
  if (Array.isArray(rawBullets)) bullets = rawBullets.filter((item): item is string => typeof item === 'string');
  else if (typeof rawBullets === 'string' && rawBullets.trim()) {
    bullets = rawBullets
      .split('\n')
      .map((line) => line.replace(/^\s*[-*•]\s*/, '').trim())
      .filter(Boolean);
  }
  if (!summary && !bullets.length) {
    throw new Error('LLM returned an empty summary');
  }
  return { summary, bullets };
}

type SectionSummary = {
  startMs: number;
  endMs: number;
  summary: string;
  bullets: string[];
};

async function generateSummary(
  service: AxAIService,
  transcript: Transcript,
  callbacks: PipelineCallbacks | undefined,
  abortSignal: AbortSignal | undefined,
): Promise<{ summary: SummaryResult; sections: SectionSummary[] }> {
  const chunks = chunkTranscript(transcript.cues);
  if (!chunks.length) throw new Error('transcript has no cues to summarize');
  callbacks?.onProgress?.({
    stage: 'summary',
    message: chunks.length === 1 ? 'Summarizing transcript…' : `Summarizing ${chunks.length} transcript sections…`,
    current: 0,
    total: chunks.length,
  });

  if (chunks.length === 1) {
    const program = ax(SUMMARY_CHUNK_PROGRAM);
    program.setInstruction(SUMMARY_CHUNK_INSTRUCTION);
    const stream = program.streamingForward(
      service,
      {
        transcriptChunk: chunks[0].text,
        chunkLabel: `${formatTimestamp(chunks[0].startMs)} - ${formatTimestamp(chunks[0].endMs)}`,
      },
      { modelConfig: { maxTokens: 1200 }, timeout: 240_000, abortSignal },
    );
    const result = await consumeSummaryStream(stream, 'conciseSummary', 'keyPoints', callbacks?.onSummaryDelta);
    callbacks?.onProgress?.({ stage: 'summary', message: 'Summary complete', current: 1, total: 1 });
    const summary = { tldr: result.summary, bullets: result.bullets };
    return {
      summary,
      sections: [
        {
          startMs: chunks[0].startMs,
          endMs: chunks[0].endMs,
          summary: result.summary,
          bullets: result.bullets,
        },
      ],
    };
  }

  const mapProgram = ax(SUMMARY_CHUNK_PROGRAM);
  mapProgram.setInstruction(SUMMARY_CHUNK_INSTRUCTION);
  const sectionSummaries: SectionSummary[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    callbacks?.onProgress?.({
      stage: 'summary',
      message: `Summarizing section ${index + 1} of ${chunks.length}…`,
      current: index,
      total: chunks.length,
    });
    const result = await mapProgram.forward(
      service,
      {
        transcriptChunk: chunk.text,
        chunkLabel: `${formatTimestamp(chunk.startMs)} - ${formatTimestamp(chunk.endMs)}`,
      },
      { modelConfig: { maxTokens: 900 }, timeout: 240_000, abortSignal },
    );
    sectionSummaries.push({
      startMs: chunk.startMs,
      endMs: chunk.endMs,
      summary: String(result.conciseSummary ?? '').trim(),
      bullets: Array.isArray(result.keyPoints) ? result.keyPoints.map(String) : [],
    });
  }

  const combined = sectionSummaries
    .map(
      (section, index) =>
        `Section ${index + 1} (${formatTimestamp(section.startMs)} - ${formatTimestamp(section.endMs)}):\n${section.summary}\nKey points: ${section.bullets.join('; ')}`,
    )
    .join('\n\n');
  callbacks?.onProgress?.({
    stage: 'summary',
    message: 'Combining section summaries…',
    current: chunks.length - 1,
    total: chunks.length,
  });
  const reduceProgram = ax(SUMMARY_REDUCE_PROGRAM);
  reduceProgram.setInstruction(SUMMARY_REDUCE_INSTRUCTION);
  const stream = reduceProgram.streamingForward(
    service,
    { chunkSummaries: combined },
    { modelConfig: { maxTokens: 1200 }, timeout: 240_000, abortSignal },
  );
  const result = await consumeSummaryStream(
    stream,
    'overviewSummary',
    'keyBullets',
    callbacks?.onSummaryDelta,
  );
  callbacks?.onProgress?.({
    stage: 'summary',
    message: 'Summary complete',
    current: chunks.length,
    total: chunks.length,
  });
  return {
    summary: { tldr: result.summary, bullets: result.bullets },
    sections: sectionSummaries,
  };
}

function buildChapterOverview(transcript: Transcript, sections: SectionSummary[]): string {
  const sectionText = sections
    .map(
      (section, index) =>
        `Section ${index + 1} [${formatTimestamp(section.startMs)} - ${formatTimestamp(section.endMs)}]: ${section.summary} Key points: ${section.bullets.join('; ')}`,
    )
    .join('\n');
  const maxLines = 90;
  const stride = Math.max(1, Math.ceil(transcript.cues.length / maxLines));
  const sampled: string[] = [];
  for (let index = 0; index < transcript.cues.length; index += stride) {
    const cue = transcript.cues[index];
    sampled.push(
      `[${formatTimestamp(cue.startMs)}] ${cue.text.replace(/\s+/g, ' ').trim().slice(0, 140)}`,
    );
  }
  const lastCue = transcript.cues[transcript.cues.length - 1];
  if (lastCue) {
    const lastLine = `[${formatTimestamp(lastCue.startMs)}] ${lastCue.text.replace(/\s+/g, ' ').trim().slice(0, 140)}`;
    if (sampled[sampled.length - 1] !== lastLine) sampled.push(lastLine);
  }
  return `Section summaries:\n${sectionText}\n\nSampled transcript outline (exact cue start timestamps):\n${sampled.join('\n')}`;
}

async function generateChapters(
  service: AxAIService,
  transcript: Transcript,
  sections: SectionSummary[],
  callbacks: PipelineCallbacks | undefined,
  abortSignal: AbortSignal | undefined,
): Promise<Chapter[]> {
  const overview = buildChapterOverview(transcript, sections);
  const baseTask = `Create timestamped chapters for the video ${JSON.stringify(transcript.title)}. The transcript has ${transcript.cues.length} cues over ${formatTimestamp(transcript.durationMs)}.\n\n${overview}\n\nUse the overview to propose chapters and the tools only for details or exact cue confirmation, then return the chapters array.`;
  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tools = makeTools(transcript, [], undefined, false, 10);
    const program = ax(CHAPTER_PROGRAM, { functions: tools });
    program.setInstruction(CHAPTER_INSTRUCTION);
    callbacks?.onProgress?.({
      stage: 'chapters',
      message: attempt === 0 ? 'Exploring transcript for chapters…' : 'Repairing chapter timestamps…',
    });
    const task =
      attempt === 0
        ? baseTask
        : `${baseTask}\n\nYour previous answer failed validation: ${lastError}. Re-check the transcript with the tools and return corrected chapters.`;
    try {
      const result = await program.forward(
        service,
        {
          chapterTask: task,
          videoTitle: transcript.title,
          videoDuration: formatTimestamp(transcript.durationMs),
        },
        {
          maxSteps: 18,
          modelConfig: { maxTokens: 2500 },
          timeout: 300_000,
          abortSignal,
          onFunctionCall: (call) => {
            callbacks?.onProgress?.({
              stage: 'chapters',
              message: `Chapter agent used ${call.fn}${call.ok ? '' : ' (failed)'}`,
            });
          },
        },
      );
      return validateAndNormalizeChapters(result.chapters, transcript);
    } catch (err) {
      if (err instanceof TranscriptValidationError) {
        lastError = err.message;
        continue;
      }
      throw err;
    }
  }
  throw new TranscriptValidationError(`chapter generation failed validation after retry: ${lastError}`);
}

export async function analyzeTranscript(options: AnalyzeOptions): Promise<AnalyzeResult> {
  const { settings, transcript, callbacks, abortSignal } = options;
  assertTranscriptWithinLimit(transcript, settings);
  const service = options.aiService ?? createAiService(settings);
  const { summary, sections } = await generateSummary(service, transcript, callbacks, abortSignal);
  const chapters = await generateChapters(service, transcript, sections, callbacks, abortSignal);
  return { summary, chapters };
}

export function formatQaHistory(history: QaMessage[], maxChars = 8000): string {
  const lines: string[] = [];
  for (const message of history.slice(-12)) {
    const prefix = message.role === 'user' ? 'User' : 'Assistant';
    const citations = message.citations?.length
      ? ` [citations: ${message.citations.map((c) => formatTimestamp(c.startMs)).join(', ')}]`
      : '';
    lines.push(`${prefix}: ${message.content}${citations}`);
  }
  let text = lines.join('\n');
  if (text.length > maxChars) text = text.slice(text.length - maxChars);
  return text || '(no previous messages)';
}

export async function answerQuestion(options: AskOptions): Promise<AskResult> {
  const { settings, transcript, chapters, question, history, callbacks, abortSignal } = options;
  assertTranscriptWithinLimit(transcript, settings);
  if (!question.trim()) throw new Error('Question is empty');
  const service = options.aiService ?? createAiService(settings);
  const tools = makeTools(transcript, chapters, options.seek, true, 8);
  const program = ax(QA_PROGRAM, { functions: tools });
  program.setInstruction(QA_INSTRUCTION);
  callbacks?.onProgress?.({ stage: 'qa', message: 'Answering question…' });
  const result = await program.forward(
    service,
    {
      questionText: question.trim(),
      videoTitle: transcript.title,
      videoDuration: formatTimestamp(transcript.durationMs),
      conversationHistory: formatQaHistory(history),
    },
    {
      maxSteps: 14,
      modelConfig: { maxTokens: 1600 },
      timeout: 300_000,
      abortSignal,
      onFunctionCall: (call) => {
        callbacks?.onProgress?.({
          stage: 'qa',
          message: `Q&A agent used ${call.fn}${call.ok ? '' : ' (failed)'}`,
        });
      },
    },
  );
  const answer = typeof result.answerText === 'string' ? result.answerText.trim() : '';
  if (!answer) throw new Error('LLM returned an empty answer');
  const citations = validateAndNormalizeCitations(result.citations, transcript);
  callbacks?.onProgress?.({ stage: 'qa', message: 'Answer complete' });
  return { answer, citations };
}
