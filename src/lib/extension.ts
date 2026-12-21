import type { SeekResult } from './pipeline';
import type { ContentFetchResult, Transcript } from './types';
import { cuesToSrt, extractYoutubeSubtitles } from './youtubeSubtitles';
import type { CookieLike } from './youtubeSubtitles';

export async function getYouTubeCookies(): Promise<CookieLike[]> {
  const collected: CookieLike[] = [];
  const seen = new Set<string>();
  for (const domain of ['youtube.com', 'www.youtube.com', 'youtu.be']) {
    try {
      const cookies = await browser.cookies.getAll({ domain });
      for (const cookie of cookies) {
        const key = `${cookie.name}\t${cookie.domain ?? ''}\t${cookie.path ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          session: cookie.session,
          expirationDate: cookie.expirationDate,
        });
      }
    } catch {
      // permission or store unavailable for this domain; continue
    }
  }
  return collected;
}

async function contentScriptFetch(
  tabId: number,
  input: string,
  init?: RequestInit,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init?.headers) {
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
  }
  let body: string | undefined;
  if (typeof init?.body === 'string') body = init.body;
  else if (init?.body !== undefined && init?.body !== null) {
    throw new Error('Unsupported request body type for content-script fetch bridge.');
  }
  let result: ContentFetchResult | undefined;
  try {
    result = (await browser.tabs.sendMessage(tabId, {
      type: 'tldw:fetch',
      url: input,
      method: init?.method ?? 'GET',
      headers,
      body,
    })) as ContentFetchResult | undefined;
  } catch (err) {
    throw new Error(
      `YouTube content script is not reachable in this tab (${err instanceof Error ? err.message : String(err)}). Reload the YouTube page and try again.`,
    );
  }
  if (!result?.success) {
    throw new Error(result?.error ?? 'YouTube content script fetch failed.');
  }
  return new Response(result.body ?? '', {
    status: result.status ?? 500,
    statusText: result.statusText ?? '',
  });
}

export async function extractForVideo(
  videoId: string,
  language: string,
  tabId: number | undefined,
): Promise<Transcript> {
  if (tabId === undefined) {
    throw new Error(
      'No active YouTube watch tab is available. Reload the YouTube page and try again.',
    );
  }
  const cookies = await getYouTubeCookies();
  return extractYoutubeSubtitles(videoId, {
    language,
    cookies,
    fetchImpl: (input, init) => contentScriptFetch(tabId, String(input), init),
  });
}

export function sanitizeFilename(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'subtitle';
}

export async function downloadSrt(transcript: Transcript): Promise<void> {
  const srt = cuesToSrt(transcript.cues);
  const filename = sanitizeFilename(
    `${transcript.title}-${transcript.videoId}-${transcript.language}.srt`,
  );
  const blob = new Blob([srt], { type: 'application/x-subrip;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    await browser.downloads.download({ url, filename, saveAs: false });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

export async function seekVideo(tabId: number | undefined, timeMs: number): Promise<SeekResult> {
  if (tabId === undefined) {
    return { ok: false, message: 'No active YouTube tab is being followed.' };
  }
  try {
    const response = (await browser.tabs.sendMessage(tabId, { type: 'tldw:seek', timeMs })) as
      | { ok?: boolean; appliedMs?: number; message?: string }
      | undefined;
    if (response?.ok) {
      return { ok: true, appliedMs: response.appliedMs ?? timeMs };
    }
    return { ok: false, message: response?.message ?? 'The YouTube page rejected the seek.' };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Could not reach the YouTube tab.',
    };
  }
}
