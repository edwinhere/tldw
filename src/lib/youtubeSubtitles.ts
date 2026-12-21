import type { Cue, Transcript } from './types';

export class SubtitleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubtitleError';
  }
}

export type CookieLike = {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  session?: boolean;
  expirationDate?: number;
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ExtractOptions = {
  language?: string;
  cookies?: CookieLike[];
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  userAgent?: string;
};

const YOUTUBE = 'https://www.youtube.com';
const PLAYER_API = `${YOUTUBE}/youtubei/v1/player`;

const WEB_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TV_UA = 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version';

type InnertubeClient = {
  clientName: string;
  clientVersion: string;
  clientNumber: number;
  userAgent: string;
};

type PlayerResponse = Record<string, any>;

type Track = {
  baseUrl: string;
  languageCode?: string;
  vssId?: string;
  kind?: string;
  name?: unknown;
  isTranslatable?: boolean;
  responseIndex: number;
  trackIndex: number;
  client: string;
};

type Json3Event = {
  tStartMs?: number;
  dDurationMs?: number;
  aAppend?: number;
  segs?: Array<{ utf8?: string; tOffsetMs?: number; acAsrConf?: number }>;
};

export type Json3Data = {
  events?: Json3Event[];
};

type WatchData = {
  html: string;
  ytcfg: Record<string, any>;
  initialPr: PlayerResponse | null;
};

function renderText(obj: unknown): string {
  if (!obj || typeof obj !== 'object') return '';
  const record = obj as Record<string, any>;
  if (typeof record.simpleText === 'string') return record.simpleText;
  if (Array.isArray(record.runs)) {
    return record.runs
      .map((run: unknown) =>
        run && typeof run === 'object' && typeof (run as Record<string, any>).text === 'string'
          ? (run as Record<string, any>).text
          : '',
      )
      .join('');
  }
  return '';
}

function playabilityMessage(pr: PlayerResponse): string {
  const ps = (pr.playabilityStatus ?? {}) as Record<string, any>;
  const status = typeof ps.status === 'string' ? ps.status : 'UNKNOWN';
  const parts: string[] = [status];
  if (ps.reason) parts.push(String(ps.reason));
  const renderer = (ps.errorScreen?.playerErrorMessageRenderer ?? {}) as Record<string, any>;
  const texts: string[] = [];
  for (const key of ['title', 'reason', 'subreason']) {
    const text = renderText(renderer[key]);
    if (text && !texts.includes(text)) texts.push(text);
  }
  if (texts.length) parts.push(texts.join(' - '));
  return parts.join(': ');
}

function trackLang(track: Track): string {
  let vssId = track.vssId ?? '';
  if (vssId.startsWith('a.')) vssId = vssId.slice(2);
  vssId = vssId.replace(/^\.+/, '');
  return vssId || track.languageCode || '';
}

function isAuto(track: Track): boolean {
  return track.kind === 'asr' || (track.vssId ?? '').startsWith('a.');
}

function needsPoToken(track: Track): boolean {
  try {
    const query = new URL(track.baseUrl).searchParams;
    for (const value of query.getAll('exp')) {
      if (value.includes('xpe') || value.includes('xpv')) return true;
    }
  } catch {
    // malformed URL: let the fetch attempt report it
  }
  return false;
}

function trackMatches(track: Track, language: string): boolean {
  const target = language.toLowerCase();
  const codes = new Set(
    [track.languageCode ?? '', trackLang(track), (track.vssId ?? '').replace(/^\.+/, '')].filter(Boolean),
  );
  for (const code of codes) {
    if (code.toLowerCase() === target) return true;
  }
  return false;
}

function captionTracks(pr: PlayerResponse): Track[] {
  const tracks = pr.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (!Array.isArray(tracks)) return [];
  return tracks
    .filter((track): track is Record<string, any> => Boolean(track && typeof track === 'object' && track.baseUrl))
    .map((track, index) => ({
      baseUrl: String(track.baseUrl),
      languageCode: typeof track.languageCode === 'string' ? track.languageCode : undefined,
      vssId: typeof track.vssId === 'string' ? track.vssId : undefined,
      kind: typeof track.kind === 'string' ? track.kind : undefined,
      name: track.name,
      isTranslatable: Boolean(track.isTranslatable),
      responseIndex: 0,
      trackIndex: index,
      client: '',
    }));
}

export function parseVideoId(value: string): string {
  const trimmed = value.trim();
  if (/^[0-9A-Za-z_-]{11}$/.test(trimmed)) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SubtitleError(`cannot find a YouTube video ID in ${JSON.stringify(value)}`);
  }
  const host = parsed.hostname.toLowerCase();
  let videoId: string | null = null;
  if (host.endsWith('youtu.be')) {
    videoId = parsed.pathname.replace(/^\/+/, '').split('/')[0] || null;
  } else if (host.includes('youtube.com') || host.includes('youtube-nocookie.com')) {
    videoId = parsed.searchParams.get('v');
    if (!videoId) {
      const match = parsed.pathname.match(/\/(?:shorts|embed|live|v)\/([0-9A-Za-z_-]{11})/);
      if (match) videoId = match[1];
    }
  }
  if (videoId && /^[0-9A-Za-z_-]{11}$/.test(videoId)) return videoId;
  throw new SubtitleError(`cannot find a YouTube video ID in ${JSON.stringify(value)}`);
}

async function sha1Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function cookieValue(cookies: CookieLike[], name: string): string | undefined {
  for (const cookie of cookies) {
    if (cookie.name !== name) continue;
    if (cookie.domain && !cookie.domain.includes('youtube.com')) continue;
    return cookie.value;
  }
  return undefined;
}

function looksAuthenticated(cookies: CookieLike[]): boolean {
  const sid =
    cookieValue(cookies, 'SAPISID') ??
    cookieValue(cookies, '__Secure-3PAPISID') ??
    cookieValue(cookies, '__Secure-1PAPISID');
  return Boolean(cookieValue(cookies, 'LOGIN_INFO') && sid);
}

async function authHeaders(
  cookies: CookieLike[],
  sessionIndex: number | null,
  delegatedSessionId: string | null,
): Promise<Record<string, string>> {
  const timestamp = String(Math.round(Date.now() / 1000));
  const origin = YOUTUBE;
  const authorizations: string[] = [];
  const schemes: Array<[string, string]> = [
    ['SAPISIDHASH', 'SAPISID'],
    ['SAPISID1PHASH', '__Secure-1PAPISID'],
    ['SAPISID3PHASH', '__Secure-3PAPISID'],
  ];
  for (const [scheme, cookieName] of schemes) {
    const sid = cookieValue(cookies, cookieName);
    if (!sid) continue;
    const digest = await sha1Hex(`${timestamp} ${sid} ${origin}`);
    authorizations.push(`${scheme} ${timestamp}_${digest}`);
  }
  const headers: Record<string, string> = {};
  if (authorizations.length) {
    headers.Authorization = authorizations.join(' ');
    headers['X-Origin'] = origin;
  }
  if (delegatedSessionId) headers['X-Goog-PageId'] = delegatedSessionId;
  if (delegatedSessionId || sessionIndex !== null) {
    headers['X-Goog-AuthUser'] = sessionIndex !== null ? String(sessionIndex) : '0';
  }
  if (looksAuthenticated(cookies)) headers['X-Youtube-Bootstrap-Logged-In'] = 'true';
  return headers;
}

export function parseJson3ToCues(data: Json3Data): Cue[] {
  const events = Array.isArray(data.events) ? data.events : [];
  const segEvents = events.filter((event) => event && Array.isArray(event.segs));
  const cues: Cue[] = [];
  for (let index = 0; index < segEvents.length; index += 1) {
    const event = segEvents[index];
    let text = (event.segs ?? [])
      .map((seg) => (seg && typeof seg.utf8 === 'string' ? seg.utf8 : ''))
      .join('');
    if (event.aAppend) {
      if (cues.length && text.trim()) {
        cues[cues.length - 1].text += text;
      }
      continue;
    }
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!text) continue;
    const startMs = Number(event.tStartMs ?? 0);
    const duration = event.dDurationMs;
    let endMs = duration !== undefined ? startMs + Number(duration) : undefined;
    const nextEvent = segEvents[index + 1];
    if (nextEvent?.aAppend) {
      const boundary = Number(nextEvent.tStartMs ?? 0);
      if (boundary > startMs) endMs = boundary;
    }
    if (endMs === undefined || endMs <= startMs) {
      if (nextEvent) {
        const nextStart = Number(nextEvent.tStartMs ?? 0);
        if (nextStart > startMs) endMs = nextStart;
      }
      if (endMs === undefined || endMs <= startMs) endMs = startMs + 1000;
    }
    cues.push({ startMs, endMs, text });
  }
  if (!cues.length) {
    throw new SubtitleError('json3 subtitle data contained no caption events');
  }
  return cues;
}

export function cuesToSrt(cues: Cue[]): string {
  return cues
    .map((cue, index) => {
      const block = `${index + 1}\n${srtTime(cue.startMs)} --> ${srtTime(cue.endMs)}\n${cue.text}\n`;
      return block;
    })
    .join('\n');
}

export function srtTime(ms: number): string {
  const total = Math.max(0, Math.trunc(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

class YouTubeSession {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly ua: string;
  private readonly cookies: CookieLike[];
  private sessionIndex: number | null = null;
  private delegatedSessionId: string | null = null;

  constructor(options: ExtractOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.ua = options.userAgent ?? WEB_UA;
    this.cookies = options.cookies ?? [];
  }

  private async request(url: string, init: RequestInit = {}): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = new Headers(init.headers);
      if (!headers.has('User-Agent')) headers.set('User-Agent', this.ua);
      if (!headers.has('Accept-Language')) headers.set('Accept-Language', 'en-US,en;q=0.9');
      const response = await this.fetchImpl(url, { ...init, headers, signal: controller.signal });
      if (!response.ok) {
        const body = (await response.text().catch(() => '')).slice(0, 300).trim();
        throw new SubtitleError(`HTTP ${response.status} for ${url}: ${body || response.statusText}`);
      }
      return await response.text();
    } catch (err) {
      if (err instanceof SubtitleError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new SubtitleError(`network error for ${url}: ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const body = await this.request(url, init);
    try {
      return JSON.parse(body) as T;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new SubtitleError(`invalid JSON from ${url}: ${message}`);
    }
  }

  private async fetchWatchPage(videoId: string): Promise<WatchData> {
    const url = `${YOUTUBE}/watch?v=${videoId}&hl=en&gl=US`;
    const html = await this.request(url);
    const ytcfg: Record<string, any> = {};
    const re = /ytcfg\.set\(\s*(\{.+?\})\s*\);/gs;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
      try {
        Object.assign(ytcfg, JSON.parse(match[1]));
      } catch {
        // ignore unrelated ytcfg fragments
      }
    }
    let initialPr: PlayerResponse | null = null;
    const prMatch =
      /ytInitialPlayerResponse\s*=\s*\{/.exec(html) ??
      /ytInitialPlayerResponse["']?\s*\]\s*=\s*\{/.exec(html);
    if (prMatch) {
      try {
        const braceIndex = html.indexOf('{', prMatch.index);
        const parsed = JSON.parse(extractBalancedJson(html, braceIndex));
        if (parsed && typeof parsed === 'object') initialPr = parsed as PlayerResponse;
      } catch {
        initialPr = null;
      }
    }
    return { html, ytcfg, initialPr };
  }

  private async signatureTimestamp(ytcfg: Record<string, any>): Promise<number | null> {
    if (ytcfg.STS !== undefined && ytcfg.STS !== null) {
      const parsed = Number(ytcfg.STS);
      if (Number.isFinite(parsed)) return parsed;
    }
    let playerUrl = typeof ytcfg.PLAYER_JS_URL === 'string' ? ytcfg.PLAYER_JS_URL : '';
    if (!playerUrl) return null;
    if (playerUrl.startsWith('/')) playerUrl = `${YOUTUBE}${playerUrl}`;
    try {
      const code = await this.request(playerUrl, { headers: { 'User-Agent': WEB_UA } });
      const match = /(?:signatureTimestamp|sts)\s*:\s*(\d{5,8})/.exec(code);
      return match ? Number(match[1]) : null;
    } catch {
      return null;
    }
  }

  private clientConfig(clientKey: 'tv' | 'web', ytcfg: Record<string, any>): InnertubeClient {
    if (clientKey === 'tv') {
      return {
        clientName: 'TVHTML5',
        clientVersion: '5.20260707',
        clientNumber: 7,
        userAgent: TV_UA,
      };
    }
    const contextClient = ytcfg.INNERTUBE_CONTEXT?.client ?? {};
    return {
      clientName: 'WEB',
      clientVersion:
        typeof ytcfg.INNERTUBE_CLIENT_VERSION === 'string' && ytcfg.INNERTUBE_CLIENT_VERSION
          ? ytcfg.INNERTUBE_CLIENT_VERSION
          : typeof contextClient.clientVersion === 'string' && contextClient.clientVersion
            ? contextClient.clientVersion
            : '2.20260708.00.00',
      clientNumber: 1,
      userAgent:
        typeof contextClient.userAgent === 'string' && contextClient.userAgent
          ? contextClient.userAgent
          : WEB_UA,
    };
  }

  private async playerResponse(
    videoId: string,
    clientKey: 'tv' | 'web',
    ytcfg: Record<string, any>,
    visitorData: string,
    sts: number,
  ): Promise<PlayerResponse> {
    const client = this.clientConfig(clientKey, ytcfg);
    const clientCtx: Record<string, any> = {
      clientName: client.clientName,
      clientVersion: client.clientVersion,
      hl: 'en',
      gl: 'US',
      visitorData,
      userAgent: client.userAgent,
    };
    if (clientKey === 'tv') {
      delete clientCtx.gl;
      clientCtx.timeZone = 'UTC';
      clientCtx.utcOffsetMinutes = 0;
    }
    const body = {
      context: { client: clientCtx },
      videoId,
      playbackContext: {
        contentPlaybackContext: {
          html5Preference: 'HTML5_PREF_WANTS',
          signatureTimestamp: sts,
        },
      },
      contentCheckOk: true,
      racyCheckOk: true,
    };
    const params = new URLSearchParams({ prettyPrint: 'false' });
    if (typeof ytcfg.INNERTUBE_API_KEY === 'string' && ytcfg.INNERTUBE_API_KEY) {
      params.set('key', ytcfg.INNERTUBE_API_KEY);
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': String(client.clientNumber),
      'X-YouTube-Client-Version': client.clientVersion,
      'X-Goog-Visitor-Id': visitorData,
      Origin: YOUTUBE,
      Referer: `${YOUTUBE}/watch?v=${videoId}`,
      'User-Agent': client.userAgent,
      ...(await authHeaders(this.cookies, this.sessionIndex, this.delegatedSessionId)),
    };
    if (!visitorData) delete headers['X-Goog-Visitor-Id'];
    return this.requestJson<PlayerResponse>(`${PLAYER_API}?${params.toString()}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  private async fetchJson3(track: Track, videoId: string): Promise<Json3Data> {
    const parsed = new URL(track.baseUrl);
    const pairs: Array<[string, string]> = [];
    for (const [key, value] of parsed.searchParams) {
      if (key !== 'fmt' && key !== 'xosf') pairs.push([key, value]);
    }
    pairs.push(['fmt', 'json3']);
    const query = new URLSearchParams();
    for (const [key, value] of pairs) query.append(key, value);
    const url = `${parsed.origin}${parsed.pathname}?${query.toString()}`;
    const body = await this.request(url, {
      headers: {
        'User-Agent': this.ua,
        Origin: YOUTUBE,
        Referer: `${YOUTUBE}/watch?v=${videoId}`,
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    if (!body.trim()) {
      throw new SubtitleError(
        'YouTube returned an empty subtitle body; this caption URL likely requires a PO token (experiment exp=xpe/xpv)',
      );
    }
    try {
      return JSON.parse(body) as Json3Data;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new SubtitleError(`subtitle response is not valid json3: ${message}`);
    }
  }

  async extract(videoId: string, requestedLanguage: string): Promise<Transcript> {
    const { html, ytcfg, initialPr } = await this.fetchWatchPage(videoId);
    const visitorData =
      (typeof ytcfg.VISITOR_DATA === 'string' && ytcfg.VISITOR_DATA) ||
      ytcfg.INNERTUBE_CONTEXT?.client?.visitorData ||
      initialPr?.responseContext?.visitorData ||
      '';
    const sts = await this.signatureTimestamp(ytcfg);
    if (!sts) {
      throw new SubtitleError(
        'could not find the player signatureTimestamp (ytcfg STS / player JS); YouTube may have changed its page format',
      );
    }
    const rawSessionIndex = ytcfg.SESSION_INDEX;
    this.sessionIndex =
      rawSessionIndex !== undefined && rawSessionIndex !== null && Number.isFinite(Number(rawSessionIndex))
        ? Number(rawSessionIndex)
        : null;
    this.delegatedSessionId =
      typeof ytcfg.DELEGATED_SESSION_ID === 'string' && ytcfg.DELEGATED_SESSION_ID
        ? ytcfg.DELEGATED_SESSION_ID
        : null;

    const responses: Array<{ client: 'tv' | 'web'; pr: PlayerResponse }> = [];
    const errors: string[] = [];
    for (const clientKey of ['tv', 'web'] as const) {
      try {
        const pr = await this.playerResponse(videoId, clientKey, ytcfg, visitorData, sts);
        const status = pr.playabilityStatus?.status;
        if (status === 'OK') responses.push({ client: clientKey, pr });
        else errors.push(`${clientKey}: ${playabilityMessage(pr)}`);
      } catch (err) {
        errors.push(`${clientKey}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!responses.length) {
      const detail = errors.join('; ') || 'no response';
      const lower = detail.toLowerCase();
      const hint =
        lower.includes('members') || lower.includes('sign in') || lower.includes('login') ||
        lower.includes('private') || lower.includes('subscription')
          ? ' If this is a members-only video, make sure Firefox is logged in to an account with the required channel membership.'
          : '';
      throw new SubtitleError(`YouTube did not return a playable video (${detail}).${hint}`);
    }

    const allTracks: Track[] = [];
    responses.forEach(({ client, pr }, responseIndex) => {
      for (const track of captionTracks(pr)) {
        track.responseIndex = responseIndex;
        track.client = client;
        allTracks.push(track);
      }
    });

    const sortTracks = (tracks: Track[]): Track[] =>
      [...tracks].sort((a, b) => {
        const pot = Number(needsPoToken(a)) - Number(needsPoToken(b));
        if (pot !== 0) return pot;
        const auto = Number(isAuto(a)) - Number(isAuto(b));
        if (auto !== 0) return auto;
        if (a.responseIndex !== b.responseIndex) return a.responseIndex - b.responseIndex;
        return a.trackIndex - b.trackIndex;
      });

    const warnings: string[] = [];
    let candidates = sortTracks(allTracks.filter((track) => trackMatches(track, requestedLanguage)));
    if (!candidates.length) {
      const available = Array.from(
        new Set(allTracks.map((track) => `${trackLang(track)} (${isAuto(track) ? 'auto' : 'manual'})`)),
      );
      if (!allTracks.length) {
        throw new SubtitleError('this video has no caption tracks');
      }
      candidates = sortTracks(allTracks);
      const fallback = candidates[0];
      warnings.push(
        `Requested language ${JSON.stringify(requestedLanguage)} not available; using ${JSON.stringify(trackLang(fallback))} (${isAuto(fallback) ? 'auto-generated' : 'manual'}). Available: ${available.join(', ')}`,
      );
    }

    const failures: string[] = [];
    let json3: Json3Data | null = null;
    let selected: Track | null = null;
    for (const track of candidates) {
      try {
        json3 = await this.fetchJson3(track, videoId);
        selected = track;
        break;
      } catch (err) {
        failures.push(`${track.client}/${trackLang(track)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!json3 || !selected) {
      throw new SubtitleError(`could not download subtitles (${failures.join('; ')})`);
    }

    const cues = parseJson3ToCues(json3);
    const primary = responses[0].pr;
    const details = primary.videoDetails ?? {};
    const title =
      typeof details.title === 'string' && details.title
        ? details.title
        : extractTitleFromHtml(html) || videoId;
    const durationSeconds = Number(details.lengthSeconds);
    const maxCueEnd = cues.reduce((max, cue) => Math.max(max, cue.endMs), 0);
    const durationMs =
      Number.isFinite(durationSeconds) && durationSeconds > 0
        ? durationSeconds * 1000
        : maxCueEnd;

    return {
      videoId,
      title,
      author: typeof details.author === 'string' ? details.author : undefined,
      durationMs,
      requestedLanguage,
      language: trackLang(selected) || requestedLanguage,
      trackKind: isAuto(selected) ? 'auto' : 'manual',
      cues,
      warnings,
      fetchedAt: Date.now(),
    };
  }
}

function extractBalancedJson(text: string, start: number): string {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced JSON');
}

function extractTitleFromHtml(html: string): string | undefined {
  const match = /<title>([^<]+)<\/title>/.exec(html);
  if (!match) return undefined;
  const decoded = match[1]
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
  return decoded.replace(/\s*-\s*YouTube\s*$/i, '').trim() || undefined;
}

export async function extractYoutubeSubtitles(
  inputVideo: string,
  options: ExtractOptions = {},
): Promise<Transcript> {
  const videoId = parseVideoId(inputVideo);
  const session = new YouTubeSession(options);
  return session.extract(videoId, (options.language ?? 'en').trim() || 'en');
}
