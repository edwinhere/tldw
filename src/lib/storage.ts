import type { Analysis, Transcript } from './types';

const DB_NAME = 'tldw';
const DB_VERSION = 1;
const TRANSCRIPTS = 'transcripts';
const ANALYSES = 'analyses';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  dbPromise = promise;
  if (typeof indexedDB === 'undefined') {
    reject(new Error('IndexedDB is not available'));
    return promise;
  }
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(TRANSCRIPTS)) {
      db.createObjectStore(TRANSCRIPTS, { keyPath: 'key' });
    }
    if (!db.objectStoreNames.contains(ANALYSES)) {
      db.createObjectStore(ANALYSES, { keyPath: 'key' });
    }
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('failed to open IndexedDB'));
  return promise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  return promise;
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore, transaction: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const db = await openDb();
  const transaction = db.transaction(storeName, mode);
  const store = transaction.objectStore(storeName);
  const result = await action(store, transaction);
  const done = Promise.withResolvers<void>();
  transaction.oncomplete = () => done.resolve();
  transaction.onerror = () => done.reject(transaction.error ?? new Error('IndexedDB transaction failed'));
  transaction.onabort = () => done.reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
  await done.promise;
  return result;
}

export function transcriptCacheKey(videoId: string, language: string): string {
  return `${videoId}:${language.toLowerCase()}`;
}

export function analysisCacheKey(
  videoId: string,
  language: string,
  provider: string,
  model: string,
): string {
  return `${videoId}:${language.toLowerCase()}:${provider}:${model}`;
}

export type StoredTranscript = Transcript & { key: string };

export async function getTranscript(
  videoId: string,
  language: string,
): Promise<Transcript | undefined> {
  const key = transcriptCacheKey(videoId, language);
  const record = await withStore<StoredTranscript | undefined>(TRANSCRIPTS, 'readonly', (store) =>
    requestToPromise<StoredTranscript | undefined>(store.get(key)),
  );
  if (!record) return undefined;
  const { key: _key, ...transcript } = record;
  return transcript;
}

export async function putTranscript(transcript: Transcript): Promise<void> {
  const record: StoredTranscript = {
    ...transcript,
    key: transcriptCacheKey(transcript.videoId, transcript.requestedLanguage),
  };
  await withStore(TRANSCRIPTS, 'readwrite', (store) => requestToPromise(store.put(record)));
}

export async function getAnalysis(key: string): Promise<Analysis | undefined> {
  return withStore<Analysis | undefined>(ANALYSES, 'readonly', (store) =>
    requestToPromise<Analysis | undefined>(store.get(key)),
  );
}

export async function putAnalysis(analysis: Analysis): Promise<void> {
  await withStore(ANALYSES, 'readwrite', (store) => requestToPromise(store.put(analysis)));
}

export async function deleteAnalysis(key: string): Promise<void> {
  await withStore(ANALYSES, 'readwrite', (store) => requestToPromise(store.delete(key)));
}

async function deleteWhere(
  storeName: string,
  predicate: (value: Record<string, unknown>) => boolean,
): Promise<void> {
  await withStore(storeName, 'readwrite', (store, transaction) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (predicate(cursor.value as Record<string, unknown>)) cursor.delete();
      cursor.continue();
    };
    return transaction;
  });
}

export async function clearVideoCache(videoId: string): Promise<void> {
  const predicate = (value: Record<string, unknown>) => value.videoId === videoId;
  await deleteWhere(TRANSCRIPTS, predicate);
  await deleteWhere(ANALYSES, predicate);
}

export async function clearAllCache(): Promise<void> {
  await withStore(TRANSCRIPTS, 'readwrite', (store) => requestToPromise(store.clear()));
  await withStore(ANALYSES, 'readwrite', (store) => requestToPromise(store.clear()));
}
