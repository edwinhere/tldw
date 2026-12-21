import { useCallback, useEffect, useRef, useState } from 'react';
import {
  answerQuestion,
  analyzeTranscript,
  formatQaHistory,
  type ProgressEvent,
  type SeekResult,
} from '../lib/pipeline';
import {
  downloadSrt,
  extractForVideo,
  seekVideo,
  sanitizeFilename,
} from '../lib/extension';
import { loadSettings, saveSettings } from '../lib/settings';
import {
  analysisCacheKey,
  clearVideoCache,
  getAnalysis,
  getTranscript,
  putAnalysis,
  putTranscript,
} from '../lib/storage';
import {
  formatTimestamp,
  cueLine,
} from '../lib/transcript';
import {
  CLOUD_PROVIDERS,
  PROVIDER_LABELS,
  type ActiveVideoMessage,
  type Analysis,
  type QaMessage,
  type Settings,
  type Transcript,
  type VideoInfo,
} from '../lib/types';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cueClickLabel(startMs: number): string {
  return formatTimestamp(startMs);
}

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [activeVideo, setActiveVideo] = useState<VideoInfo | null>(null);
  const [activeTabId, setActiveTabId] = useState<number | undefined>();
  const [transcript, setTranscript] = useState<Transcript | undefined>();
  const [analysis, setAnalysis] = useState<Analysis | undefined>();
  const [action, setAction] = useState<'fetch' | 'analyze' | 'qa' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState('');
  const [summaryDraft, setSummaryDraft] = useState('');
  const [question, setQuestion] = useState('');
  const [pendingConsent, setPendingConsent] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  const windowIdRef = useRef<number | undefined>(undefined);

  const refreshCache = useCallback(
    async (video: VideoInfo | null, currentSettings: Settings | null) => {
      if (!video || !currentSettings) {
        setTranscript(undefined);
        setAnalysis(undefined);
        return;
      }
      const cachedTranscript = await getTranscript(video.videoId, currentSettings.language);
      const key = analysisCacheKey(
        video.videoId,
        currentSettings.language,
        currentSettings.provider,
        currentSettings.model,
      );
      const cachedAnalysis = await getAnalysis(key);
      setTranscript(cachedTranscript);
      setAnalysis(cachedAnalysis);
    },
    [],
  );

  useEffect(() => {
    let disposed = false;
    (async () => {
      const loaded = await loadSettings().catch(() => null);
      if (disposed) return;
      setSettings(loaded);
      try {
        const win = await browser.windows.getCurrent();
        windowIdRef.current = win.id;
      } catch {
        windowIdRef.current = undefined;
      }
      const response = (await browser.runtime
        .sendMessage({
          type: 'tldw:request-active-video',
          windowId: windowIdRef.current,
        })
        .catch(() => null)) as { video?: VideoInfo | null; tabId?: number } | null;
      if (!disposed && response) {
        setActiveVideo(response.video ?? null);
        setActiveTabId(response.tabId);
      }
      if (!disposed && response?.video && loaded) {
        await refreshCache(response.video, loaded);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [refreshCache]);

  useEffect(() => {
    const listener = (message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const msg = message as ActiveVideoMessage;
      if (msg.type !== 'tldw:active-video') return;
      if (
        msg.windowId !== undefined &&
        windowIdRef.current !== undefined &&
        msg.windowId !== windowIdRef.current
      ) {
        return;
      }
      setActiveVideo(msg.video ?? null);
      setActiveTabId(msg.tabId);
      setError(null);
      setNotice(null);
      setAnalysis(undefined);
      setTranscript(undefined);
      if (msg.video && settings) {
        void refreshCache(msg.video, settings);
      }
    };
    browser.runtime.onMessage.addListener(listener);
    return () => browser.runtime.onMessage.removeListener(listener);
  }, [refreshCache, settings]);

  useEffect(() => {
    const listener = (changes: Record<string, { newValue?: unknown }>, areaName: string) => {
      if (areaName !== 'local' || !changes.settings?.newValue) return;
      void loadSettings().then((next) => setSettings(next));
    };
    if (browser.storage?.onChanged) {
      browser.storage.onChanged.addListener(listener);
      return () => browser.storage.onChanged.removeListener(listener);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (!settings) return;
    void refreshCache(activeVideo, settings);
  }, [activeVideo, settings?.language, settings?.provider, settings?.model, settings, refreshCache]);

  const ensureTranscript = useCallback(
    async (currentSettings: Settings): Promise<Transcript> => {
      if (!activeVideo) throw new Error('No YouTube video is active.');
      if (
        transcript &&
        transcript.videoId === activeVideo.videoId &&
        transcript.requestedLanguage === currentSettings.language
      ) {
        return transcript;
      }
      const extracted = await extractForVideo(
        activeVideo.videoId,
        currentSettings.language,
        activeTabId,
      );
      await putTranscript(extracted);
      setTranscript(extracted);
      return extracted;
    },
    [activeTabId, activeVideo, transcript],
  );

  const handleFetch = useCallback(async () => {
    if (!activeVideo || !settings) return;
    setAction('fetch');
    setError(null);
    setNotice(null);
    try {
      const extracted = await extractForVideo(
        activeVideo.videoId,
        settings.language,
        activeTabId,
      );
      await putTranscript(extracted);
      setTranscript(extracted);
      setNotice(
        extracted.warnings.length
          ? extracted.warnings.join(' ')
          : `Fetched ${extracted.cues.length} cues (${extracted.trackKind}, ${extracted.language}).`,
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAction(null);
    }
  }, [activeTabId, activeVideo, settings]);

  const runAnalyze = useCallback(
    async (currentSettings: Settings) => {
      if (!activeVideo) return;
      setAction('analyze');
      setError(null);
      setNotice(null);
      setProgress('Preparing transcript…');
      setSummaryDraft('');
      const handleProgress = (event: ProgressEvent) => setProgress(event.message);
      try {
        const activeTranscript = await ensureTranscript(currentSettings);
        const result = await analyzeTranscript({
          settings: currentSettings,
          transcript: activeTranscript,
          callbacks: {
            onProgress: handleProgress,
            onSummaryDelta: (text) => setSummaryDraft(text),
          },
        });
        const key = analysisCacheKey(
          activeTranscript.videoId,
          currentSettings.language,
          currentSettings.provider,
          currentSettings.model,
        );
        const next: Analysis = {
          key,
          videoId: activeTranscript.videoId,
          language: currentSettings.language,
          provider: currentSettings.provider,
          model: currentSettings.model,
          summary: result.summary,
          chapters: result.chapters,
          qa: analysis?.key === key ? analysis.qa : [],
          updatedAt: Date.now(),
        };
        await putAnalysis(next);
        setAnalysis(next);
        setNotice('Analysis saved in local cache.');
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setAction(null);
        setProgress('');
        setSummaryDraft('');
      }
    },
    [activeVideo, analysis, ensureTranscript],
  );

  const handleAnalyze = useCallback(() => {
    if (!settings || !activeVideo) return;
    if (CLOUD_PROVIDERS[settings.provider] && !settings.consentAcknowledged[settings.provider]) {
      setPendingConsent(true);
      return;
    }
    void runAnalyze(settings);
  }, [activeVideo, runAnalyze, settings]);

  const approveConsent = useCallback(async () => {
    if (!settings) return;
    const next = await saveSettings({
      ...settings,
      consentAcknowledged: { ...settings.consentAcknowledged, [settings.provider]: true },
    });
    setSettings(next);
    setPendingConsent(false);
    void runAnalyze(next);
  }, [runAnalyze, settings]);

  const handleAsk = useCallback(async () => {
    if (!settings || !transcript || !analysis || !question.trim()) return;
    setAction('qa');
    setError(null);
    setNotice(null);
    setProgress('Asking the model…');
    try {
      const result = await answerQuestion({
        settings,
        transcript,
        chapters: analysis.chapters,
        question: question.trim(),
        history: analysis.qa,
        callbacks: { onProgress: (event) => setProgress(event.message) },
        seek: (timeMs) => seekVideo(activeTabId, timeMs),
      });
      const now = Date.now();
      const qaEntry: QaMessage[] = [
        { role: 'user', content: question.trim(), createdAt: now },
        { role: 'assistant', content: result.answer, citations: result.citations, createdAt: now + 1 },
      ];
      const next: Analysis = {
        ...analysis,
        qa: [...analysis.qa, ...qaEntry],
        updatedAt: now + 1,
      };
      await putAnalysis(next);
      setAnalysis(next);
      setQuestion('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setAction(null);
      setProgress('');
    }
  }, [activeTabId, analysis, question, settings, transcript]);

  const handleSeek = useCallback(
    async (timeMs: number, label?: string) => {
      const result: SeekResult = await seekVideo(activeTabId, timeMs);
      if (result.ok) {
        setNotice(`Seeked to ${label ?? formatTimestamp(timeMs)}.`);
      } else {
        setNotice(result.message ?? 'Could not seek the YouTube player.');
      }
    },
    [activeTabId],
  );

  const handleDownload = useCallback(async () => {
    if (!transcript) return;
    setError(null);
    try {
      await downloadSrt(transcript);
      setNotice(
        `Download requested: ${sanitizeFilename(`${transcript.title}-${transcript.videoId}-${transcript.language}.srt`)}`,
      );
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [transcript]);

  const handleClear = useCallback(async () => {
    if (!activeVideo) return;
    try {
      await clearVideoCache(activeVideo.videoId);
      setTranscript(undefined);
      setAnalysis(undefined);
      setSummaryDraft('');
      setNotice('Cleared cached transcript and analysis for this video.');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [activeVideo]);

  const busy = action !== null;
  const providerLabel = settings ? PROVIDER_LABELS[settings.provider] : '';

  return (
    <main className="app" data-testid="app">
      <header className="header">
        <div className="brand">
          <img
            className="logo"
            src="./icons/icon-48.png"
            alt="tldw logo"
            width={30}
            height={30}
          />
          <div>
            <h1>tldw</h1>
            <p className="subtitle">YouTube subtitles, summary, chapters &amp; Q&amp;A</p>
          </div>
        </div>
        <button
          type="button"
          className="link-button"
          onClick={() => browser.runtime.openOptionsPage?.()}
          data-testid="open-options"
        >
          Settings
        </button>
      </header>

      {!settings && <p className="muted">Loading settings…</p>}

      {settings && (
        <>
          <section className="card video-card" aria-live="polite">
            {activeVideo ? (
              <>
                <p className="video-title" data-testid="video-title">
                  {activeVideo.title || activeVideo.videoId}
                </p>
                <p className="muted small">
                  {activeVideo.videoId} · {settings.language} · {providerLabel} / {settings.model}
                </p>
                <div className="button-row">
                  <button
                    type="button"
                    onClick={handleFetch}
                    disabled={busy}
                    data-testid="fetch-button"
                  >
                    {action === 'fetch' ? 'Fetching…' : transcript ? 'Refresh subtitles' : 'Fetch subtitles'}
                  </button>
                  <button
                    type="button"
                    onClick={handleAnalyze}
                    disabled={busy}
                    data-testid="analyze-button"
                  >
                    {action === 'analyze'
                      ? 'Analyzing…'
                      : analysis
                        ? 'Re-analyze'
                        : 'Analyze'}
                  </button>
                  <button
                    type="button"
                    onClick={handleDownload}
                    disabled={!transcript || busy}
                    data-testid="download-button"
                  >
                    Download SRT
                  </button>
                  <button
                    type="button"
                    onClick={handleClear}
                    disabled={(!transcript && !analysis) || busy}
                    data-testid="clear-button"
                  >
                    Clear
                  </button>
                </div>
              </>
            ) : (
              <p className="muted" data-testid="no-video">
                Open a YouTube watch page in the active tab, then click the tldw toolbar button.
              </p>
            )}
          </section>

          {pendingConsent && settings && (
            <section className="card consent-card" data-testid="consent-card">
              <p>
                <strong>Send transcript to {providerLabel}?</strong>
              </p>
              <p className="muted small">
                Clicking Analyze sends the video transcript and your questions to {providerLabel}
                using your configured API key. This confirmation is shown once per cloud provider.
              </p>
              <div className="button-row">
                <button type="button" onClick={approveConsent} data-testid="consent-approve">
                  Send and analyze
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setPendingConsent(false)}
                  data-testid="consent-cancel"
                >
                  Cancel
                </button>
              </div>
            </section>
          )}

          {error && (
            <p className="banner error" role="alert" data-testid="error">
              {error}
            </p>
          )}
          {notice && (
            <p className="banner notice" role="status" data-testid="notice">
              {notice}
            </p>
          )}
          {progress && (
            <p className="muted small progress" data-testid="progress">
              {progress}
            </p>
          )}

          {transcript && (
            <section className="card" data-testid="transcript-card">
              <h2>Transcript</h2>
              <p className="muted small" data-testid="transcript-meta">
                {transcript.cues.length} cues · {formatTimestamp(transcript.durationMs)} ·{' '}
                {transcript.trackKind} · {transcript.language}
              </p>
              {transcript.warnings.map((warning) => (
                <p className="banner warning" key={warning}>
                  {warning}
                </p>
              ))}
              <button
                type="button"
                className="link-button"
                onClick={() => setShowTranscript((value) => !value)}
                data-testid="toggle-transcript"
              >
                {showTranscript ? 'Hide caption cues' : 'Show caption cues'}
              </button>
              {showTranscript && (
                <ol className="cue-list" data-testid="cue-list">
                  {transcript.cues.map((cue, index) => (
                    <li key={`${cue.startMs}-${index}`}>
                      <button
                        type="button"
                        className="cue-button"
                        onClick={() => handleSeek(cue.startMs)}
                        title="Seek to this cue"
                      >
                        {cueLine(cue)}
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </section>
          )}

          {(analysis || summaryDraft) && (
            <section className="card" data-testid="summary-card">
              <h2>Summary</h2>
              {analysis ? (
                <>
                  <p data-testid="summary-tldr">{analysis.summary.tldr}</p>
                  <ul data-testid="summary-bullets">
                    {analysis.summary.bullets.map((bullet, index) => (
                      <li key={`${index}-${bullet}`}>{bullet}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <p className="muted" data-testid="summary-draft">
                  {summaryDraft || 'Generating summary…'}
                </p>
              )}
            </section>
          )}

          {analysis && (
            <section className="card" data-testid="chapters-card">
              <h2>Chapters</h2>
              <ol className="chapter-list">
                {analysis.chapters.map((chapter, index) => (
                  <li key={`${chapter.startMs}-${index}`} data-testid="chapter-item">
                    <button
                      type="button"
                      className="timestamp-button"
                      onClick={() => handleSeek(chapter.startMs, cueClickLabel(chapter.startMs))}
                      data-testid="chapter-timestamp"
                    >
                      {cueClickLabel(chapter.startMs)}
                    </button>
                    <div>
                      <strong>{chapter.title}</strong>
                      {chapter.summary && <p className="muted small">{chapter.summary}</p>}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {analysis && transcript && (
            <section className="card" data-testid="qa-card">
              <h2>Ask about this video</h2>
              <div className="qa-history">
                {analysis.qa.length === 0 && (
                  <p className="muted small">Questions are answered from the transcript with citations.</p>
                )}
                {analysis.qa.map((message, index) => (
                  <div
                    key={`${message.createdAt}-${index}`}
                    className={`qa-message ${message.role}`}
                    data-testid={`qa-${message.role}`}
                  >
                    <p>{message.content}</p>
                    {message.citations && message.citations.length > 0 && (
                      <div className="citation-row">
                        {message.citations.map((citation) => (
                          <button
                            type="button"
                            key={`${citation.startMs}-${citation.endMs}`}
                            className="timestamp-button"
                            onClick={() => handleSeek(citation.startMs)}
                            title={citation.quote}
                            data-testid="qa-citation"
                          >
                            {formatTimestamp(citation.startMs)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <form
                className="qa-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleAsk();
                }}
              >
                <textarea
                  value={question}
                  onChange={(event) => setQuestion(event.target.value)}
                  placeholder="Ask a question about the transcript…"
                  rows={2}
                  disabled={busy}
                  data-testid="qa-input"
                />
                <button type="submit" disabled={busy || !question.trim()} data-testid="qa-submit">
                  {action === 'qa' ? 'Answering…' : 'Ask'}
                </button>
              </form>
              {analysis.qa.length > 0 && (
                <details className="history-debug">
                  <summary>Conversation context</summary>
                  <pre>{formatQaHistory(analysis.qa)}</pre>
                </details>
              )}
            </section>
          )}
        </>
      )}
    </main>
  );
}
