import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cuesToSrt,
  extractYoutubeSubtitles,
  parseJson3ToCues,
  parseVideoId,
  srtTime,
  type CookieLike,
  type FetchLike,
} from './youtubeSubtitles';

describe('youtube subtitle port helpers', () => {
  it('parses video IDs and URLs', () => {
    expect(parseVideoId('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1s')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(() => parseVideoId('not a video')).toThrow(/cannot find a YouTube video ID/);
  });

  it('converts json3 events with aAppend boundaries and missing durations', () => {
    const cues = parseJson3ToCues({
      events: [
        { tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: 'hello ' }, { utf8: 'world' }] },
        { tStartMs: 2500, aAppend: 1, segs: [{ utf8: '\n' }] },
        { tStartMs: 3000, segs: [{ utf8: 'no duration' }] },
        { tStartMs: 5000, dDurationMs: 800, segs: [{ utf8: 'last' }] },
      ],
    });
    expect(cues).toEqual([
      { startMs: 0, endMs: 2500, text: 'hello world' },
      { startMs: 3000, endMs: 5000, text: 'no duration' },
      { startMs: 5000, endMs: 5800, text: 'last' },
    ]);
    expect(srtTime(1_360)).toBe('00:00:01,360');
    expect(cuesToSrt(cues)).toContain('00:00:00,000 --> 00:00:02,500\nhello world');
  });

  it('rejects empty json3 data', () => {
    expect(() => parseJson3ToCues({ events: [] })).toThrow(/no caption events/);
  });
});

function fixtureFetch(options: {
  playerResponses: Array<Record<string, unknown>>;
  json3?: Record<string, unknown>;
}): FetchLike {
  const ytcfg = {
    STS: 20_802_001,
    VISITOR_DATA: 'visitor-fixture',
    INNERTUBE_API_KEY: 'fixture-key',
    INNERTUBE_CLIENT_VERSION: '2.20261217.11.00',
  };
  const watchHtml = `<html><body><script>ytcfg.set(${JSON.stringify(ytcfg)});</script></body></html>`;
  let playerCall = 0;
  const requestedUrls: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    requestedUrls.push(url.toString());
    if (url.pathname === '/watch') {
      return new Response(watchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (url.pathname === '/youtubei/v1/player') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { videoId?: string };
      expect(body.videoId).toBe('dQw4w9WgXcQ');
      const response = options.playerResponses[Math.min(playerCall, options.playerResponses.length - 1)];
      playerCall += 1;
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.pathname === '/api/timedtext') {
      expect(url.searchParams.get('fmt')).toBe('json3');
      expect(url.searchParams.has('xosf')).toBe(false);
      return new Response(JSON.stringify(options.json3 ?? { events: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };
  Object.assign(fetchImpl, { requestedUrls });
  return fetchImpl;
}

describe('fixture player flow', () => {
  it('falls back to the first available track with a warning when the requested language is missing', async () => {
    const data = {
      events: [
        { tStartMs: 1000, dDurationMs: 1200, segs: [{ utf8: 'Hallo' }] },
        { tStartMs: 2500, dDurationMs: 1000, segs: [{ utf8: 'Welt' }] },
      ],
    };
    const fetchImpl = fixtureFetch({
      json3: data,
      playerResponses: [
        {
          playabilityStatus: { status: 'OK' },
          videoDetails: { title: 'Fixture Video', lengthSeconds: '60', author: 'Author' },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=de',
                  languageCode: 'de',
                  vssId: '.de',
                  name: { simpleText: 'German' },
                },
              ],
            },
          },
        },
      ],
    });
    const transcript = await extractYoutubeSubtitles('dQw4w9WgXcQ', {
      language: 'en',
      fetchImpl,
    });
    expect(transcript.videoId).toBe('dQw4w9WgXcQ');
    expect(transcript.title).toBe('Fixture Video');
    expect(transcript.durationMs).toBe(60_000);
    expect(transcript.language).toBe('de');
    expect(transcript.trackKind).toBe('manual');
    expect(transcript.cues).toHaveLength(2);
    expect(transcript.warnings[0]).toContain('Requested language "en" not available');
  });

  it('prefers a manual track over a PO-token-bound auto track for the requested language', async () => {
    const fetchImpl = fixtureFetch({
      json3: { events: [{ tStartMs: 0, dDurationMs: 500, segs: [{ utf8: 'manual' }] }] },
      playerResponses: [
        {
          playabilityStatus: { status: 'OK' },
          videoDetails: { title: 'PO Test', lengthSeconds: '10' },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&exp=xpe',
                  languageCode: 'en',
                  vssId: 'a.en',
                  kind: 'asr',
                  name: { runs: [{ text: 'English (auto-generated)' }] },
                },
              ],
            },
          },
        },
        {
          playabilityStatus: { status: 'OK' },
          videoDetails: { title: 'PO Test', lengthSeconds: '10' },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en',
                  languageCode: 'en',
                  vssId: '.en',
                  name: { simpleText: 'English' },
                },
              ],
            },
          },
        },
      ],
    });
    const transcript = await extractYoutubeSubtitles('dQw4w9WgXcQ', {
      language: 'en',
      fetchImpl,
    });
    expect(transcript.language).toBe('en');
    expect(transcript.trackKind).toBe('manual');
    expect(transcript.cues[0].text).toBe('manual');
    expect(transcript.warnings).toEqual([]);
  });

  it('reports members-only/login errors with a cookies hint', async () => {
    const fetchImpl = fixtureFetch({
      playerResponses: [
        {
          playabilityStatus: {
            status: 'UNPLAYABLE',
            reason: 'This video is available to this channel\u2019s members on level: Member',
          },
        },
      ],
    });
    await expect(
      extractYoutubeSubtitles('dQw4w9WgXcQ', { language: 'en', fetchImpl }),
    ).rejects.toThrow(/members-only video.*channel membership/i);
  });
});

type YtCookie = CookieLike & { domain?: string };

async function loadFirefoxYoutubeCookies(): Promise<YtCookie[] | null> {
  const ytDlpPath = process.env.TLDW_YTDLP_PATH ?? join(homedir(), 'dev', 'yt-dlp');
  if (!existsSync(ytDlpPath)) return null;
  const script = [
    'import json, sys',
    'from yt_dlp.cookies import extract_cookies_from_browser',
    "jar = extract_cookies_from_browser('firefox')",
    'out = [{"name": c.name, "value": c.value, "domain": c.domain, "path": c.path,',
    '        "secure": c.secure, "httpOnly": c.has_nonstandard_attr("HttpOnly"),',
    '        "session": c.discard, "expirationDate": c.expires}',
    "       for c in jar if 'youtube.com' in (c.domain or '') or 'youtu.be' in (c.domain or '')]",
    'print(json.dumps(out))',
  ].join('\n');
  const env = { ...process.env };
  env.PYTHONPATH = env.PYTHONPATH ? `${ytDlpPath}:${env.PYTHONPATH}` : ytDlpPath;
  const result = spawnSync('python3', ['-c', script], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(result.stdout) as YtCookie[];
    return Array.isArray(parsed) && parsed.length ? parsed : null;
  } catch {
    return null;
  }
}

function nodeFetchWithCookies(cookies: CookieLike[]): FetchLike {
  const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
  return async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    if (url.hostname.endsWith('youtube.com') || url.hostname.endsWith('youtu.be')) {
      headers.set('Cookie', cookieHeader);
    }
    return fetch(input, { ...init, headers });
  };
}

describe('live YouTube extraction', () => {
  it('extracts public subtitles from dQw4w9WgXcQ', async () => {
    const transcript = await extractYoutubeSubtitles('dQw4w9WgXcQ', {
      language: 'en',
      timeoutMs: 45_000,
    });
    expect(transcript.videoId).toBe('dQw4w9WgXcQ');
    expect(transcript.cues.length).toBeGreaterThan(20);
    expect(transcript.title.length).toBeGreaterThan(3);
    const text = transcript.cues.map((cue) => cue.text).join(' ').toLowerCase();
    expect(text).toContain('strangers to love');
  });

  it('extracts members-only subtitles from HikP0cdxDAE with Firefox cookies', async (context) => {
    const cookies = await loadFirefoxYoutubeCookies();
    if (!cookies) {
      context.skip();
      return;
    }
    const transcript = await extractYoutubeSubtitles('HikP0cdxDAE', {
      language: 'en',
      timeoutMs: 60_000,
      cookies,
      fetchImpl: nodeFetchWithCookies(cookies),
    });
    expect(transcript.videoId).toBe('HikP0cdxDAE');
    expect(transcript.cues.length).toBeGreaterThan(100);
    expect(transcript.cues.map((cue) => cue.text).join(' ').toLowerCase()).toContain('members');
  });

  it('extracts members-only subtitles from NUfWzH2XGDw with Firefox cookies', async (context) => {
    const cookies = await loadFirefoxYoutubeCookies();
    if (!cookies) {
      context.skip();
      return;
    }
    const transcript = await extractYoutubeSubtitles('NUfWzH2XGDw', {
      language: 'en',
      timeoutMs: 60_000,
      cookies,
      fetchImpl: nodeFetchWithCookies(cookies),
    });
    expect(transcript.videoId).toBe('NUfWzH2XGDw');
    expect(transcript.cues.length).toBeGreaterThan(100);
    expect(transcript.language).toBe('en');
  });
});
