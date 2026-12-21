import type { ActiveVideoMessage, VideoInfo } from './lib/types';

type ActiveState = { video: VideoInfo | null; tabId?: number };

const lastByWindow = new Map<number, ActiveState>();

async function broadcastActive(
  windowId: number,
  tabId: number | undefined,
  video: VideoInfo | null,
): Promise<void> {
  lastByWindow.set(windowId, { video, tabId });
  const message: ActiveVideoMessage = {
    type: 'tldw:active-video',
    video,
    windowId,
    tabId,
  };
  try {
    await browser.runtime.sendMessage(message);
  } catch {
    // no sidebar listening yet
  }
}

async function queryTabVideo(tabId: number): Promise<VideoInfo | null> {
  try {
    const video = await browser.tabs.sendMessage(tabId, { type: 'tldw:get-video' });
    if (video && typeof video === 'object' && typeof video.videoId === 'string') {
      return video as VideoInfo;
    }
  } catch {
    // tab is not a YouTube watch page or content script is not ready
  }
  return null;
}

async function refreshActiveTab(windowId?: number): Promise<ActiveState> {
  const tabs = windowId === undefined
    ? await browser.tabs.query({ active: true, currentWindow: true })
    : await browser.tabs.query({ active: true, windowId });
  const tab = tabs[0];
  if (!tab?.id) return { video: null };
  const targetWindow = tab.windowId ?? windowId ?? 0;
  const video = await queryTabVideo(tab.id);
  if (video) {
    lastByWindow.set(targetWindow, { video, tabId: tab.id });
  } else {
    lastByWindow.set(targetWindow, { video: null, tabId: tab.id });
  }
  return { video, tabId: tab.id };
}

browser.action.onClicked.addListener(async () => {
  try {
    if (typeof browser.sidebarAction.toggle === 'function') {
      await browser.sidebarAction.toggle();
    } else {
      const isOpen = await browser.sidebarAction.isOpen({});
      if (isOpen) await browser.sidebarAction.close();
      else await browser.sidebarAction.open();
    }
  } catch (err) {
    console.error('tldw: failed to toggle sidebar', err);
  }
});

function isVideoInfo(value: unknown): value is VideoInfo {
  return Boolean(value && typeof value === 'object' && typeof (value as Record<string, unknown>).videoId === 'string');
}

browser.runtime.onMessage.addListener((message: unknown, sender) => {
  if (!message || typeof message !== 'object') return undefined;
  const record = message as Record<string, unknown>;

  if (record.type === 'tldw:video-changed') {
    const tab = sender.tab;
    if (tab?.id !== undefined && tab.windowId !== undefined) {
      const video = isVideoInfo(record.video) ? record.video : null;
      return broadcastActive(tab.windowId, tab.id, video).then(() => ({ ok: true }));
    }
    return Promise.resolve({ ok: false });
  }

  if (record.type === 'tldw:request-active-video') {
    const windowId = typeof record.windowId === 'number' ? record.windowId : undefined;
    return (async () => {
      const refreshed = await refreshActiveTab(windowId);
      if (refreshed.video) return refreshed;
      if (windowId !== undefined) return lastByWindow.get(windowId) ?? { video: null };
      return { video: null };
    })();
  }

  if (record.type === 'tldw:get-video') {
    return Promise.resolve(lastByWindow.get(sender.tab?.windowId ?? 0)?.video ?? null);
  }

  return undefined;
});

browser.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const video = await queryTabVideo(tabId);
  await broadcastActive(windowId, tabId, video);
});

browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab.active) return;
  const video = await queryTabVideo(tabId);
  if (tab.windowId !== undefined) await broadcastActive(tab.windowId, tabId, video);
});
