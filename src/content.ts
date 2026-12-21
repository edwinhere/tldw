import type { ContentFetchMessage, ContentFetchResult, ContentMessage, VideoInfo } from './lib/types';

const forbiddenProxyHeaders: Record<string, true> = {
  cookie: true,
  origin: true,
  referer: true,
  'user-agent': true,
  host: true,
  'content-length': true,
  connection: true,
  'transfer-encoding': true,
  'accept-encoding': true,
  'accept-charset': true,
  date: true,
  dnt: true,
  expect: true,
  'keep-alive': true,
  te: true,
  trailer: true,
  upgrade: true,
  via: true,
  'proxy-authorization': true,
  'proxy-connection': true,
};

function isAllowedYoutubeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'youtube.com' || parsed.hostname.endsWith('.youtube.com'))
    );
  } catch {
    return false;
  }
}

async function proxyFetch(message: ContentFetchMessage): Promise<ContentFetchResult> {
  if (!isAllowedYoutubeUrl(message.url)) {
    return { success: false, error: 'Content-script fetch only allows https://*.youtube.com URLs.' };
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers ?? {})) {
    if (forbiddenProxyHeaders[name.toLowerCase()]) continue;
    headers.set(name, String(value));
  }
  try {
    const response = await fetch(message.url, {
      method: message.method ?? 'GET',
      headers,
      body: message.method && message.method !== 'GET' ? message.body : undefined,
      credentials: 'include',
      redirect: 'follow',
    });
    return {
      success: true,
      status: response.status,
      statusText: response.statusText,
      body: await response.text(),
    };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function currentVideoInfo(): VideoInfo | null {
  const url = new URL(window.location.href);
  const videoId =
    url.searchParams.get('v') ??
    (url.pathname.match(/\/(?:shorts|embed|live|v)\/([0-9A-Za-z_-]{11})/)?.[1] ?? null);
  if (!videoId) return null;
  const title = document.title.replace(/\s*-\s*YouTube\s*$/i, '').trim() || undefined;
  return { videoId, title, url: url.href };
}

let lastVideoId: string | null = null;

function notifyVideoChanged(): void {
  const video = currentVideoInfo();
  const videoId = video?.videoId ?? null;
  if (videoId === lastVideoId) return;
  lastVideoId = videoId;
  browser.runtime.sendMessage({ type: 'tldw:video-changed', video }).catch(() => undefined);
}

browser.runtime.onMessage.addListener((message: ContentMessage) => {
  if (!message || typeof message !== 'object') return undefined;
  if (message.type === 'tldw:get-video') {
    return Promise.resolve(currentVideoInfo());
  }
  if (message.type === 'tldw:fetch') {
    return proxyFetch(message);
  }
  if (message.type === 'tldw:seek') {
    const timeMs = Math.max(0, Math.round(Number(message.timeMs) || 0));
    const video = document.querySelector('video');
    if (!video) {
      return Promise.resolve({ ok: false, message: 'No HTML video element found on this page.' });
    }
    const maxMs = Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : timeMs;
    const appliedMs = Math.min(timeMs, maxMs);
    video.currentTime = appliedMs / 1000;
    return Promise.resolve({ ok: true, appliedMs });
  }
  return undefined;
});

document.addEventListener('yt-navigate-finish', () => {
  notifyVideoChanged();
});
window.addEventListener('popstate', () => {
  notifyVideoChanged();
});
window.setInterval(notifyVideoChanged, 1000);
notifyVideoChanged();
