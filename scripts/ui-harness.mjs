import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright';

const DIST = resolve('dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let pathname = url.pathname === '/' ? '/sidebar.html' : url.pathname;
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const filePath = join(DIST, pathname);
    if (!filePath.startsWith(DIST)) throw new Error('bad path');
    const body = await readFile(filePath);
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  }
});
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
});

function mockBrowserScript(initialSettings) {
  return `(() => {
    const initialSettings = ${JSON.stringify(initialSettings)};
    const store = { settings: initialSettings };
    const changedListeners = [];
    const messageListeners = new Set();
    window.__seeks = [];
    window.__downloads = [];
    window.__fetchCalls = [];
    window.__proxyAuthorization = [];
    window.__optionsOpened = 0;
    window.__qaStep = 0;
    window.__chapterStep = 0;
    const video = { videoId: 'dQw4w9WgXcQ', title: 'UI Harness Video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' };
    window.browser = {
      storage: {
        local: {
          get: async (key) => {
            if (typeof key === 'string') return { [key]: store[key] };
            const out = {};
            for (const k of Object.keys(key || {})) out[k] = store[k];
            return out;
          },
          set: async (obj) => {
            const changes = {};
            for (const [k, v] of Object.entries(obj)) {
              changes[k] = { oldValue: store[k], newValue: v };
              store[k] = v;
            }
            for (const listener of [...changedListeners]) listener(changes, 'local');
          },
        },
        onChanged: {
          addListener: (fn) => changedListeners.push(fn),
          removeListener: (fn) => {
            const i = changedListeners.indexOf(fn);
            if (i >= 0) changedListeners.splice(i, 1);
          },
        },
      },
      windows: { getCurrent: async () => ({ id: 1 }) },
      runtime: {
        sendMessage: async (message) => {
          if (message && message.type === 'tldw:request-active-video') return { video, tabId: 7 };
          return undefined;
        },
        onMessage: {
          addListener: (fn) => messageListeners.add(fn),
          removeListener: (fn) => messageListeners.delete(fn),
        },
        openOptionsPage: async () => { window.__optionsOpened += 1; },
      },
      cookies: {
        getAll: async () => [
          { name: 'LOGIN_INFO', value: 'fixture-login', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, session: false, expirationDate: 2147483647 },
          { name: 'SAPISID', value: 'fixture-sapisid', domain: '.youtube.com', path: '/', secure: true, httpOnly: false, session: false, expirationDate: 2147483647 },
        ],
      },
      tabs: {
        sendMessage: async (tabId, message) => {
          if (message && message.type === 'tldw:seek') {
            window.__seeks.push({ tabId, timeMs: message.timeMs });
            return { ok: true, appliedMs: message.timeMs };
          }
          if (message && message.type === 'tldw:fetch') {
            const headers = new Headers();
            const forbidden = ['cookie', 'origin', 'referer', 'user-agent'];
            if (message.headers && message.headers.authorization) {
              window.__proxyAuthorization.push({
                url: message.url,
                authorization: message.headers.authorization,
                hasOrigin: Boolean(message.headers.origin),
              });
            }
            for (const [name, value] of Object.entries(message.headers || {})) {
              if (forbidden.includes(name.toLowerCase())) continue;
              headers.set(name, String(value));
            }
            const response = await window.fetch(message.url, {
              method: message.method || 'GET',
              headers,
              body: message.method && message.method !== 'GET' ? message.body : undefined,
              credentials: 'include',
            });
            return {
              success: true,
              status: response.status,
              statusText: response.statusText,
              body: await response.text(),
            };
          }
          return undefined;
        },
      },
      downloads: {
        download: async (options) => {
          window.__downloads.push({ filename: options.filename, url: options.url });
          return 1;
        },
      },
    };

    const ytcfg = {
      STS: 20802001,
      VISITOR_DATA: 'ui-visitor',
      INNERTUBE_API_KEY: 'ui-key',
      INNERTUBE_CLIENT_VERSION: '2.20261217.11.00',
    };
    const watchHtml = '<html><body><script>ytcfg.set(' + JSON.stringify(ytcfg) + ');</script></body></html>';
    const playerResponse = {
      playabilityStatus: { status: 'OK' },
      videoDetails: { title: 'UI Harness Video', lengthSeconds: '10', author: 'Harness' },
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
    };
    const json3 = {
      events: [
        { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Hello and welcome to the show.' }] },
        { tStartMs: 2000, dDurationMs: 3000, segs: [{ utf8: 'Today we talk about cats and dogs.' }] },
        { tStartMs: 5000, dDurationMs: 5000, segs: [{ utf8: 'Thanks for watching, goodbye.' }] },
      ],
    };

    function jsonResponse(obj) {
      return new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    function sseResponse(chunks) {
      return new Response(chunks.map((c) => 'data: ' + JSON.stringify(c) + '\\n\\n').join('') + 'data: [DONE]\\n\\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    function chunk(delta, finish) {
      return { id: 'cmpl-1', object: 'chat.completion.chunk', created: 1, model: 'qwen3.5:4b', choices: [{ index: 0, delta, finish_reason: finish ?? null }] };
    }
    function sseToolCall(name, args) {
      return sseResponse([
        chunk({
          role: 'assistant', content: '',
          tool_calls: [{ index: 0, id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        }),
        chunk({}, 'tool_calls'),
      ]);
    }
    function sseCompletion(content) {
      return sseResponse([
        chunk({ role: 'assistant', content }, null),
        chunk({}, 'stop'),
      ]);
    }

    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input instanceof Request
            ? input.url
            : String(input);
      window.__fetchCalls.push(url);
      if (url.startsWith('https://www.youtube.com/watch')) {
        return new Response(watchHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (url.startsWith('https://www.youtube.com/youtubei/v1/player')) {
        return jsonResponse(playerResponse);
      }
      if (url.startsWith('https://www.youtube.com/api/timedtext')) {
        return jsonResponse(json3);
      }
      if (url.includes('/chat/completions')) {
        const body = JSON.parse(String(init.body || '{}'));
        const toolNames = (body.tools || []).map((t) => t.function && t.function.name).filter(Boolean);
        if (toolNames.length) {
          const isQa = toolNames.includes('seekVideo');
          if (isQa) {
            window.__qaStep += 1;
            if (window.__qaStep === 1) return sseToolCall('searchTranscript', { query: 'cats' });
            if (window.__qaStep === 2) return sseToolCall('seekVideo', { timeMs: 50000 });
            return sseToolCall('__axOutput', {
              answerText: 'Cats are discussed at 00:00:02.',
              citations: [{ startMs: 2100, endMs: 4500, quote: 'cats and dogs' }],
            });
          }
          window.__chapterStep += 1;
          if (window.__chapterStep === 1) return sseToolCall('searchTranscript', { query: 'cats' });
          if (window.__chapterStep === 2) return sseToolCall('getCues', { startMs: 0, endMs: 10000 });
          return sseToolCall('__axOutput', {
            chapters: [
              { startMs: 0, endMs: 5000, title: 'Intro', summary: 'Greeting' },
              { startMs: 5000, endMs: 10000, title: 'Outro', summary: 'Goodbye' },
            ],
          });
        }
        return sseCompletion('conciseSummary: The hosts greet viewers and discuss pets.\\nkeyPoints:\\n- greeting\\n- cats and dogs');
      }
      return originalFetch(input, init);
    };
  })();`;
}

const pageErrors = [];
const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
page.on('pageerror', (error) => pageErrors.push(String(error)));
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(msg.text());
});
await page.addInitScript(
  mockBrowserScript({
    provider: 'ollama',
    model: 'qwen3.5:4b',
    language: 'en',
    maxTranscriptChars: 1_000_000,
    apiKeys: {},
    consentAcknowledged: {},
  }),
);

await page.goto(`${baseUrl}/sidebar.html`, { waitUntil: 'networkidle' });
await page.waitForSelector('[data-testid="video-title"]');
assert.equal(await page.textContent('[data-testid="video-title"]'), 'UI Harness Video');

await page.click('[data-testid="fetch-button"]');
await page.waitForSelector('[data-testid="transcript-card"]');
const meta = await page.textContent('[data-testid="transcript-meta"]');
assert.match(meta ?? '', /3 cues/);
assert.match((await page.textContent('[data-testid="notice"]')) ?? '', /Fetched 3 cues/);
const proxyAuth = await page.evaluate(() => window.__proxyAuthorization);
assert.ok(proxyAuth.some((entry) => entry.url.includes('/youtubei/v1/player')));
assert.ok(proxyAuth.every((entry) => entry.authorization.startsWith('SAPISIDHASH ')));
assert.ok(proxyAuth.every((entry) => entry.hasOrigin === true));

await page.click('[data-testid="toggle-transcript"]');
await page.waitForSelector('[data-testid="cue-list"]');
assert.equal(await page.locator('[data-testid="cue-list"] li').count(), 3);

await page.click('[data-testid="download-button"]');
const downloads = await page.evaluate(() => window.__downloads);
assert.equal(downloads.length, 1);
assert.equal(downloads[0].filename, 'UI Harness Video-dQw4w9WgXcQ-en.srt');

await page.click('[data-testid="analyze-button"]');
await page.waitForSelector('[data-testid="summary-tldr"]', { timeout: 8_000 }).catch(async (error) => {
  console.error('UI BODY AFTER ANALYZE:\n' + ((await page.textContent('body')) ?? '').slice(0, 2_000));
  console.error('PAGE ERRORS:', pageErrors);
  console.error('FETCH CALLS:', await page.evaluate(() => window.__fetchCalls));
  throw error;
});
assert.equal(
  await page.textContent('[data-testid="summary-tldr"]'),
  'The hosts greet viewers and discuss pets.',
);
assert.deepEqual(
  await page.locator('[data-testid="summary-bullets"] li').allTextContents(),
  ['greeting', 'cats and dogs'],
);
assert.equal(await page.locator('[data-testid="chapter-item"]').count(), 2);
assert.equal(await page.locator('[data-testid="chapter-timestamp"]').first().textContent(), '00:00:00');

await page.locator('[data-testid="chapter-timestamp"]').first().click();
let seeks = await page.evaluate(() => window.__seeks);
assert.equal(seeks.at(-1).timeMs, 0);

await page.fill('[data-testid="qa-input"]', 'Where are cats discussed?');
await page.click('[data-testid="qa-submit"]');
await page.waitForSelector('[data-testid="qa-assistant"]', { timeout: 8_000 }).catch(async (error) => {
  console.error('UI BODY AFTER QA:\n' + ((await page.textContent('body')) ?? '').slice(0, 2_500));
  console.error('QA STEPS:', await page.evaluate(() => ({ qa: window.__qaStep, chapter: window.__chapterStep, fetch: window.__fetchCalls })));
  console.error('PAGE ERRORS:', pageErrors);
  throw error;
});
assert.match((await page.textContent('[data-testid="qa-assistant"]')) ?? '', /Cats are discussed/);
seeks = await page.evaluate(() => window.__seeks);
assert.equal(seeks.at(-1).timeMs, 10_000);
await page.locator('[data-testid="qa-citation"]').first().click();
seeks = await page.evaluate(() => window.__seeks);
assert.equal(seeks.at(-1).timeMs, 2000);
assert.equal(await page.locator('[data-testid="qa-citation"]').first().textContent(), '00:00:02');

await mkdir('test-results', { recursive: true });
await page.screenshot({ path: 'test-results/sidebar.png', fullPage: true });

await page.click('[data-testid="clear-button"]');
await page.waitForSelector('[data-testid="transcript-card"]', { state: 'detached' });
await page.waitForSelector('[data-testid="summary-card"]', { state: 'detached' });

assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`);
await page.close();

// Consent warning path with cloud provider preset.
const consentPage = await browser.newPage({ viewport: { width: 420, height: 900 } });
const consentErrors = [];
consentPage.on('pageerror', (error) => consentErrors.push(String(error)));
await consentPage.addInitScript(
  mockBrowserScript({
    provider: 'deepseek',
    model: 'deepseek-flash',
    language: 'en',
    maxTranscriptChars: 1_000_000,
    apiKeys: { deepseek: 'test-key' },
    consentAcknowledged: {},
  }),
);
await consentPage.goto(`${baseUrl}/sidebar.html`, { waitUntil: 'networkidle' });
await consentPage.waitForSelector('[data-testid="video-title"]');
await consentPage.click('[data-testid="analyze-button"]');
await consentPage.waitForSelector('[data-testid="consent-card"]');
assert.match((await consentPage.textContent('[data-testid="consent-card"]')) ?? '', /DeepSeek/);
await consentPage.click('[data-testid="consent-cancel"]');
await consentPage.waitForSelector('[data-testid="consent-card"]', { state: 'detached' });
await consentPage.close();
assert.deepEqual(consentErrors, []);

// Options page smoke: provider switch, model catalog, save, settings persisted.
const optionsPage = await browser.newPage({ viewport: { width: 900, height: 900 } });
const optionsErrors = [];
optionsPage.on('pageerror', (error) => optionsErrors.push(String(error)));
await optionsPage.addInitScript(
  mockBrowserScript({
    provider: 'ollama',
    model: 'qwen3.5:4b',
    language: 'en',
    maxTranscriptChars: 1_000_000,
    apiKeys: {},
    consentAcknowledged: {},
  }),
);
await optionsPage.goto(`${baseUrl}/options.html`, { waitUntil: 'networkidle' });
await optionsPage.waitForSelector('[data-testid="options-app"]');
assert.equal(await optionsPage.inputValue('[data-testid="provider-select"]'), 'ollama');
await optionsPage.selectOption('[data-testid="provider-select"]', 'deepseek');
assert.equal(await optionsPage.inputValue('[data-testid="model-input"]'), 'deepseek-flash');
await optionsPage.fill('[data-testid="api-key-input"]', 'fake-test-key');
await optionsPage.fill('[data-testid="language-input"]', 'de');
await optionsPage.fill('[data-testid="max-chars-input"]', '250000');
await optionsPage.click('[data-testid="save-settings"]');
await optionsPage.waitForSelector('[data-testid="options-status"]');
const stored = await optionsPage.evaluate(() => window.browser.storage.local.get('settings'));
assert.equal(stored.settings.provider, 'deepseek');
assert.equal(stored.settings.model, 'deepseek-flash');
assert.equal(stored.settings.language, 'de');
assert.equal(stored.settings.maxTranscriptChars, 250000);
assert.equal(stored.settings.apiKeys.deepseek, 'fake-test-key');
await optionsPage.close();
assert.deepEqual(optionsErrors, []);

await browser.close();
server.close();
console.log('UI harness passed: sidebar flow, downloads, chapters, Q&A citations, consent, options, storage.');
