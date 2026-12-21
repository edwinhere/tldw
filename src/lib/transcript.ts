import type { Chapter, Citation, Cue, Transcript } from './types';

export const DEFAULT_CHUNK_CHARS = 32_000;
export const CUE_TIMESTAMP_TOLERANCE_MS = 2_500;

export class TranscriptValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptValidationError';
  }
}

export function formatTimestamp(ms: number, withMillis = false): string {
  const total = Math.max(0, Math.trunc(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  const base = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return withMillis ? `${base}.${String(millis).padStart(3, '0')}` : base;
}

export function cueLine(cue: Cue, index?: number): string {
  const prefix = index === undefined ? '' : `[${index}] `;
  return `${prefix}${formatTimestamp(cue.startMs, true)} --> ${formatTimestamp(cue.endMs, true)}: ${cue.text}`;
}

export function buildTranscriptText(cues: Cue[]): string {
  return cues.map((cue, index) => cueLine(cue, index)).join('\n');
}

export type TranscriptChunk = {
  index: number;
  startMs: number;
  endMs: number;
  text: string;
};

export function chunkTranscript(
  cues: Cue[],
  maxChars: number = DEFAULT_CHUNK_CHARS,
): TranscriptChunk[] {
  if (!cues.length) return [];
  const chunks: TranscriptChunk[] = [];
  const limit = Math.max(1000, maxChars);
  let current: Cue[] = [];
  let currentLength = 0;
  let currentIndex = 0;

  const flush = () => {
    if (!current.length) return;
    chunks.push({
      index: currentIndex,
      startMs: current[0].startMs,
      endMs: current[current.length - 1].endMs,
      text: current.map((cue, idx) => cueLine(cue, idx)).join('\n'),
    });
    currentIndex += 1;
    current = [];
    currentLength = 0;
  };

  for (const cue of cues) {
    const line = `${cueLine(cue)}\n`;
    if (current.length && currentLength + line.length > limit) flush();
    current.push(cue);
    currentLength += line.length;
  }
  flush();
  return chunks;
}

function nearestCueStart(ms: number, cues: Cue[], toleranceMs: number): number | null {
  if (!cues.length) return null;
  let low = 0;
  let high = cues.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (cues[mid].startMs < ms) low = mid + 1;
    else high = mid;
  }
  let best = cues[low].startMs;
  if (low > 0 && Math.abs(cues[low - 1].startMs - ms) <= Math.abs(best - ms)) {
    best = cues[low - 1].startMs;
  }
  return Math.abs(best - ms) <= toleranceMs ? best : null;
}

function finiteMs(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.round(num)) : null;
}

export function validateAndNormalizeChapters(
  rawChapters: unknown,
  transcript: Transcript,
): Chapter[] {
  if (!Array.isArray(rawChapters) || rawChapters.length === 0) {
    throw new TranscriptValidationError('chapter generation returned no chapters');
  }
  if (rawChapters.length > 30) {
    throw new TranscriptValidationError(`chapter generation returned too many chapters (${rawChapters.length} > 30)`);
  }
  const { cues, durationMs } = transcript;
  const timelineEnd = Math.max(durationMs, cues[cues.length - 1]?.endMs ?? 0);
  if (!timelineEnd) {
    throw new TranscriptValidationError('transcript has no usable duration');
  }
  const normalized: Array<{ startMs: number; title: string; summary: string }> = [];
  for (const [index, item] of rawChapters.entries()) {
    if (!item || typeof item !== 'object') {
      throw new TranscriptValidationError(`chapter ${index + 1} is not an object`);
    }
    const record = item as Record<string, unknown>;
    const rawStart = finiteMs(record.startMs);
    if (rawStart === null) {
      throw new TranscriptValidationError(`chapter ${index + 1} has an invalid startMs`);
    }
    const snapped = nearestCueStart(rawStart, cues, CUE_TIMESTAMP_TOLERANCE_MS);
    if (snapped === null) {
      throw new TranscriptValidationError(
        `chapter ${index + 1} startMs ${rawStart} is not grounded in any caption cue`,
      );
    }
    if (snapped >= timelineEnd) {
      throw new TranscriptValidationError(`chapter ${index + 1} starts at or after the end of the video`);
    }
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    if (!title) {
      throw new TranscriptValidationError(`chapter ${index + 1} has an empty title`);
    }
    const summary = typeof record.summary === 'string' ? record.summary.trim() : '';
    normalized.push({ startMs: snapped, title, summary });
  }
  normalized.sort((a, b) => a.startMs - b.startMs);
  const deduped: typeof normalized = [];
  for (const chapter of normalized) {
    if (deduped.length && deduped[deduped.length - 1].startMs === chapter.startMs) {
      const previous = deduped[deduped.length - 1];
      if (chapter.title.length > previous.title.length) previous.title = chapter.title;
      if (chapter.summary.length > previous.summary.length) previous.summary = chapter.summary;
      continue;
    }
    deduped.push(chapter);
  }
  if (!deduped.length) {
    throw new TranscriptValidationError('chapter generation returned no valid chapters');
  }
  return deduped.map((chapter, index) => ({
    startMs: chapter.startMs,
    endMs: deduped[index + 1]?.startMs ?? timelineEnd,
    title: chapter.title,
    summary: chapter.summary,
  }));
}

export function validateAndNormalizeCitations(
  rawCitations: unknown,
  transcript: Transcript,
): Citation[] {
  if (!Array.isArray(rawCitations)) return [];
  const { cues, durationMs } = transcript;
  const timelineEnd = Math.max(durationMs, cues[cues.length - 1]?.endMs ?? 0);
  const seen = new Set<string>();
  const citations: Citation[] = [];
  for (const item of rawCitations) {
    if (citations.length >= 10) break;
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const rawStart = finiteMs(record.startMs);
    if (rawStart === null) continue;
    const snappedStart = nearestCueStart(rawStart, cues, CUE_TIMESTAMP_TOLERANCE_MS);
    if (snappedStart === null) continue;
    const matchingCue = cues.find((cue) => cue.startMs === snappedStart);
    if (!matchingCue) continue;
    const rawEnd = finiteMs(record.endMs);
    let endMs = matchingCue.endMs;
    if (rawEnd !== null && rawEnd > snappedStart && rawEnd <= timelineEnd) {
      endMs = Math.max(snappedStart + 1, Math.min(rawEnd, timelineEnd));
    }
    const key = `${snappedStart}:${endMs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const quote = typeof record.quote === 'string' ? record.quote.trim().slice(0, 400) : undefined;
    citations.push({ startMs: snappedStart, endMs, quote: quote || undefined });
  }
  return citations;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((token) => token.length >= 2);
}

export type CueSearchResult = {
  cueIndex: number;
  startMs: number;
  endMs: number;
  text: string;
  score: number;
};

export function searchCues(cues: Cue[], query: string, limit = 10): CueSearchResult[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [];
  const queryTokens = Array.from(new Set(tokenize(normalizedQuery)));
  if (!queryTokens.length) return [];
  const results: CueSearchResult[] = [];
  cues.forEach((cue, cueIndex) => {
    const lower = cue.text.toLowerCase();
    const cueTokens = new Set(tokenize(cue.text));
    let matched = 0;
    for (const token of queryTokens) {
      if (cueTokens.has(token) || lower.includes(token)) matched += 1;
    }
    if (!matched) return;
    let score = matched / queryTokens.length;
    if (lower.includes(normalizedQuery)) score += 1;
    if (matched < queryTokens.length) score *= 0.5;
    results.push({ cueIndex, startMs: cue.startMs, endMs: cue.endMs, text: cue.text, score });
  });
  results.sort((a, b) => b.score - a.score || a.startMs - b.startMs);
  return results.slice(0, Math.max(1, Math.min(limit, 50)));
}

export type CueRangeResult = {
  startMs: number;
  endMs: number;
  cues: Array<{ index: number; startMs: number; endMs: number; text: string }>;
  truncated: boolean;
  totalMatched: number;
};

export function getCuesInRange(
  cues: Cue[],
  startMs: number,
  endMs: number,
  maxChars = 12_000,
): CueRangeResult {
  const start = Math.max(0, Math.round(startMs));
  const end = Math.max(start, Math.round(endMs));
  const matched: Array<{ index: number; cue: Cue }> = [];
  cues.forEach((cue, index) => {
    if (cue.endMs >= start && cue.startMs <= end) matched.push({ index, cue });
  });
  const result: Array<{ index: number; startMs: number; endMs: number; text: string }> = [];
  let size = 0;
  let truncated = false;
  for (const { index, cue } of matched) {
    const cost = cue.text.length + 60;
    if (size + cost > maxChars && result.length) {
      truncated = true;
      break;
    }
    result.push({ index, startMs: cue.startMs, endMs: cue.endMs, text: cue.text });
    size += cost;
  }
  return {
    startMs: start,
    endMs: end,
    cues: result,
    truncated: truncated || result.length < matched.length,
    totalMatched: matched.length,
  };
}

export function transcriptCsvForPrompt(cues: Cue[]): string {
  return cues.map((cue) => `${cue.startMs}\t${cue.endMs}\t${cue.text.replace(/\s+/g, ' ')}`).join('\n');
}
