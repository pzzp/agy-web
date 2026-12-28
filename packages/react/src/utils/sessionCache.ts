import { useEffect } from 'react';
import {
  fetchHistoricalRounds,
  flushSessionChunkBatcher,
  reconcileRoundToolCallPatches,
  sessionStore,
} from '@acp-components/core';
import type {
  AcpClient,
  AvailableCommand,
  Message,
  PlanEntry,
  SessionConfigOption,
  SessionId,
  SessionSnapshotData,
  SessionSyncCursor,
  ToolCallState,
  UsageUpdate,
} from '@acp-components/core';

const DB_NAME = 'acp-session-cache-v1';
const DB_VERSION = 3;
const STORE_NAME = 'snapshots';
const ROUNDS_STORE_NAME = 'rounds';
const IDX_SAVED_AT = 'by_savedAt';
const IDX_SESSION_ID = 'by_sessionId';
const SNAPSHOT_SCHEMA_VERSION = 2;
const ROUND_SCHEMA_VERSION = 2;

/** Maximum number of recently active sessions retained in IndexedDB (LRU). */
export const MAX_CACHED_SESSIONS = 20;
/** Maximum number of immutable historical rounds retained in IndexedDB (LRU). */
export const MAX_CACHED_ROUNDS = 400;
/** Skip persisting individual sessions larger than 4 MiB serialized JSON. */
export const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
/** Skip persisting individual rounds larger than 1 MiB serialized JSON. */
export const MAX_ROUND_BYTES = 1024 * 1024;
const IDLE_SAVE_DEBOUNCE_MS = 1500;
const TURN_END_SAVE_DEBOUNCE_MS = 250;

export interface CachedRoundRecord {
  key: string;
  version: typeof ROUND_SCHEMA_VERSION;
  sessionId: SessionId;
  roundIndex: number;
  messages: Message[];
  orphanToolCallUpdates?: Array<[string, Partial<ToolCallState>]>;
  savedAt: number;
}

export interface CachedSessionSnapshot extends SessionSnapshotData {
  version: typeof SNAPSHOT_SCHEMA_VERSION;
  sessionId: SessionId;
  cwd?: string;
  savedAt: number;
  approxBytes: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;
let customIdbFactory: IDBFactory | null = null;
const inFlightHydrations = new Map<SessionId, Promise<boolean>>();

/** Override or reset the IndexedDB factory (intended for unit tests). */
export function setSessionCacheIdbFactoryForTests(factory: IDBFactory | null): void {
  customIdbFactory = factory;
  dbPromise = null;
  idbDisabled = false;
  inFlightHydrations.clear();
}

function getIdbFactory(): IDBFactory | null {
  if (customIdbFactory) return customIdbFactory;
  if (typeof indexedDB !== 'undefined') return indexedDB;
  return null;
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (idbDisabled) return Promise.resolve(null);
  const factory = getIdbFactory();
  if (!factory) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = factory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        const tx = req.transaction;
        const snapStore = db.objectStoreNames.contains(STORE_NAME)
          ? tx?.objectStore(STORE_NAME)
          : db.createObjectStore(STORE_NAME, { keyPath: 'sessionId' });
        if (snapStore && !snapStore.indexNames.contains(IDX_SAVED_AT)) {
          snapStore.createIndex(IDX_SAVED_AT, 'savedAt', { unique: false });
        }

        const roundStore = db.objectStoreNames.contains(ROUNDS_STORE_NAME)
          ? tx?.objectStore(ROUNDS_STORE_NAME)
          : db.createObjectStore(ROUNDS_STORE_NAME, { keyPath: 'key' });
        if (roundStore && !roundStore.indexNames.contains(IDX_SAVED_AT)) {
          roundStore.createIndex(IDX_SAVED_AT, 'savedAt', { unique: false });
        }
        if (roundStore && !roundStore.indexNames.contains(IDX_SESSION_ID)) {
          roundStore.createIndex(IDX_SESSION_ID, 'sessionId', { unique: false });
        }
      };
      let blocked = false;
      req.onsuccess = () => {
        const db = req.result;
        if (blocked) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        idbDisabled = true;
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        blocked = true;
        dbPromise = null;
        resolve(null);
      };
    } catch {
      idbDisabled = true;
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

function isValidSyncCursor(value: unknown): value is SessionSyncCursor {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.epoch === 'string' &&
    c.epoch.length > 0 &&
    typeof c.generation === 'number' &&
    Number.isFinite(c.generation) &&
    typeof c.seq === 'number' &&
    Number.isFinite(c.seq) &&
    c.seq >= 0
  );
}

function isValidCachedSnapshot(value: unknown): value is CachedSessionSnapshot {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === SNAPSHOT_SCHEMA_VERSION &&
    typeof v.sessionId === 'string' &&
    v.sessionId.length > 0 &&
    Array.isArray(v.messages) &&
    v.messages.length > 0 &&
    isValidSyncCursor(v.syncCursor)
  );
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/**
 * Schedule eviction of the oldest entries from an object store using a key-only
 * cursor on `by_savedAt` chained synchronously inside IDB callbacks so the
 * `readwrite` transaction never yields to a microtask and auto-commits under
 * WebKit/Safari W3C IDB semantics.
 */
function scheduleEvictOldestByIndex(
  store: IDBObjectStore,
  maxEntries: number,
  protectedKeys: ReadonlySet<string>,
): void {
  const countReq = store.count();
  countReq.onsuccess = () => {
    let toEvict = countReq.result - maxEntries;
    if (toEvict <= 0) return;
    const cursorReq = store.index(IDX_SAVED_AT).openKeyCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor || toEvict <= 0) return;
      const pk = String(cursor.primaryKey);
      if (!protectedKeys.has(pk)) {
        store.delete(cursor.primaryKey);
        toEvict--;
      }
      if (toEvict > 0) cursor.continue();
    };
  };
}

function scheduleDeleteBySessionIdIndex(
  store: IDBObjectStore,
  sessionId: SessionId,
): void {
  const req = store.index(IDX_SESSION_ID).openKeyCursor(sessionId);
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    store.delete(cursor.primaryKey);
    cursor.continue();
  };
}

export async function loadSessionSnapshot(
  sessionId: SessionId,
): Promise<CachedSessionSnapshot | null> {
  if (!sessionId || sessionId.startsWith('draft:')) return null;
  const db = await openCacheDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const record = await requestToPromise(store.get(sessionId));
    if (!isValidCachedSnapshot(record)) return null;
    return record;
  } catch {
    return null;
  }
}

function roundCacheKey(sessionId: SessionId, roundIndex: number): string {
  return `${sessionId}:${roundIndex}`;
}

function hasUnsettledToolCall(messages: readonly Message[]): boolean {
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type !== 'tool_calls') continue;
      for (const tc of part.toolCalls) {
        if (tc.status === 'in_progress' || tc.status === 'pending') return true;
      }
    }
  }
  return false;
}

function isValidCachedRound(value: unknown): value is CachedRoundRecord {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === ROUND_SCHEMA_VERSION &&
    typeof v.key === 'string' &&
    typeof v.sessionId === 'string' &&
    typeof v.roundIndex === 'number' &&
    Number.isInteger(v.roundIndex) &&
    v.roundIndex >= 0 &&
    Array.isArray(v.messages)
  );
}

export interface GetCachedRoundsOptions {
  /** Optional collector populated with each cached round's cross-round `tool_call_update` patches. */
  orphanUpdatesByRound?: Map<number, Array<[string, Partial<ToolCallState>]>>;
}

/**
 * Look up cached immutable historical rounds for `sessionId` from IndexedDB.
 * Returns a map from round index to cached `Message[]` for all local hits.
 */
export async function getCachedRounds(
  sessionId: SessionId,
  indices: number[],
  options?: GetCachedRoundsOptions,
): Promise<Map<number, Message[]>> {
  const hits = new Map<number, Message[]>();
  if (!sessionId || sessionId.startsWith('draft:') || indices.length === 0) return hits;
  const db = await openCacheDb();
  if (!db || !db.objectStoreNames.contains(ROUNDS_STORE_NAME)) return hits;
  try {
    const tx = db.transaction(ROUNDS_STORE_NAME, 'readonly');
    const store = tx.objectStore(ROUNDS_STORE_NAME);
    const unique = Array.from(new Set(indices.filter((n) => Number.isInteger(n) && n >= 0)));
    const reads = await Promise.all(
      unique.map(async (idx) => {
        const rec = await requestToPromise(store.get(roundCacheKey(sessionId, idx)));
        return { idx, rec };
      }),
    );
    for (const { idx, rec } of reads) {
      if (
        isValidCachedRound(rec) &&
        rec.sessionId === sessionId &&
        rec.roundIndex === idx &&
        !hasUnsettledToolCall(rec.messages)
      ) {
        hits.set(idx, rec.messages);
        if (
          options?.orphanUpdatesByRound &&
          Array.isArray(rec.orphanToolCallUpdates) &&
          rec.orphanToolCallUpdates.length > 0
        ) {
          options.orphanUpdatesByRound.set(idx, rec.orphanToolCallUpdates);
        }
      }
    }
  } catch {
    // Best-effort cache lookup
  }
  return hits;
}

/**
 * Lazily persist fetched historical rounds for `sessionId` into IndexedDB
 * (LRU-bounded by `MAX_CACHED_ROUNDS`).
 */
export async function putCachedRounds(
  sessionId: SessionId,
  rounds: Array<{
    index: number;
    messages: Message[];
    orphanToolCallUpdates?: Array<[string, Partial<ToolCallState>]>;
  }>,
): Promise<void> {
  if (!sessionId || sessionId.startsWith('draft:') || rounds.length === 0) return;
  const now = Date.now();
  const records: CachedRoundRecord[] = [];
  for (const r of rounds) {
    if (
      !Number.isInteger(r.index) ||
      r.index < 0 ||
      r.messages.length === 0 ||
      hasUnsettledToolCall(r.messages)
    ) {
      continue;
    }
    const record: CachedRoundRecord = {
      key: roundCacheKey(sessionId, r.index),
      version: ROUND_SCHEMA_VERSION,
      sessionId,
      roundIndex: r.index,
      messages: r.messages,
      ...(r.orphanToolCallUpdates && r.orphanToolCallUpdates.length > 0
        ? { orphanToolCallUpdates: r.orphanToolCallUpdates }
        : {}),
      savedAt: now,
    };
    try {
      if (JSON.stringify(record).length > MAX_ROUND_BYTES) continue;
    } catch {
      continue;
    }
    records.push(record);
  }
  if (records.length === 0) return;

  const db = await openCacheDb();
  if (!db || !db.objectStoreNames.contains(ROUNDS_STORE_NAME)) return;
  try {
    const tx = db.transaction(ROUNDS_STORE_NAME, 'readwrite');
    const store = tx.objectStore(ROUNDS_STORE_NAME);
    const freshKeys = new Set<string>();
    for (const rec of records) {
      freshKeys.add(rec.key);
      store.put(rec);
    }
    scheduleEvictOldestByIndex(store, MAX_CACHED_ROUNDS, freshKeys);
    await txDone(tx);
  } catch {
    // Best-effort cache write
  }
}

export interface ResolvedHistoricalRounds {
  cached: Map<number, Message[]>;
  orphanUpdatesByRound: Map<number, Array<[string, Partial<ToolCallState>]>>;
  batchUnresolvedOrphans: Map<string, Partial<ToolCallState>> | undefined;
}

/**
 * Resolve requested historical rounds from IndexedDB + ACP RPC, always reconcile
 * cross-round `tool_call_update` patches (even on 100% cache hits), and persist
 * newly fetched rounds back into IndexedDB.
 */
export async function fetchAndCacheSessionRounds(
  sessionId: SessionId,
  wanted: number[],
  client: AcpClient | null | undefined,
): Promise<ResolvedHistoricalRounds | null> {
  const orphanUpdatesByRound = new Map<
    number,
    Array<[string, Partial<ToolCallState>]>
  >();
  const cached = await getCachedRounds(sessionId, wanted, { orphanUpdatesByRound });
  const missing = wanted.filter((idx) => !cached.has(idx));

  let fetchedIndices: number[] = [];
  if (missing.length > 0) {
    if (!client) return null;
    const fetched = await fetchHistoricalRounds(client, sessionId, missing, {
      orphanUpdatesByRound,
    });
    if (fetched.size > 0) {
      fetchedIndices = Array.from(fetched.keys());
      for (const [idx, msgs] of fetched) {
        cached.set(idx, msgs);
      }
    }
  }

  for (const [idx, msgs] of cached) {
    let needsRoundIndex = false;
    for (const m of msgs) {
      if (m.roundIndex !== idx) {
        needsRoundIndex = true;
        break;
      }
    }
    if (needsRoundIndex) {
      cached.set(
        idx,
        msgs.map((m) => (m.roundIndex === idx ? m : { ...m, roundIndex: idx })),
      );
    }
  }

  const storeOrphans = sessionStore.getState().sessions.get(sessionId)?.orphanedToolCallUpdates;
  const batchUnresolvedOrphans =
    orphanUpdatesByRound.size > 0 || (storeOrphans && storeOrphans.size > 0)
      ? reconcileRoundToolCallPatches(cached, orphanUpdatesByRound, storeOrphans)
      : undefined;

  if (fetchedIndices.length > 0) {
    const toCache: Array<{
      index: number;
      messages: Message[];
      orphanToolCallUpdates?: Array<[string, Partial<ToolCallState>]>;
    }> = [];
    for (const idx of fetchedIndices) {
      const msgs = cached.get(idx);
      if (!msgs) continue;
      const orphans = orphanUpdatesByRound.get(idx);
      toCache.push({
        index: idx,
        messages: msgs,
        ...(orphans && orphans.length > 0 ? { orphanToolCallUpdates: orphans } : {}),
      });
    }
    if (toCache.length > 0) {
      void putCachedRounds(sessionId, toCache);
    }
  }

  return { cached, orphanUpdatesByRound, batchUnresolvedOrphans };
}

export async function deleteSessionSnapshot(sessionId: SessionId): Promise<void> {
  if (!sessionId) return;
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(sessionId);
    await txDone(tx);
  } catch {
    // Best-effort cleanup
  }
  if (db.objectStoreNames.contains(ROUNDS_STORE_NAME)) {
    try {
      const tx = db.transaction(ROUNDS_STORE_NAME, 'readwrite');
      const store = tx.objectStore(ROUNDS_STORE_NAME);
      scheduleDeleteBySessionIdIndex(store, sessionId);
      await txDone(tx);
    } catch {
      // Best-effort cleanup
    }
  }
}

export async function clearSessionSnapshots(): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).clear();
    await txDone(tx);
  } catch {
    // Best-effort cleanup
  }
  if (db.objectStoreNames.contains(ROUNDS_STORE_NAME)) {
    try {
      const tx = db.transaction(ROUNDS_STORE_NAME, 'readwrite');
      tx.objectStore(ROUNDS_STORE_NAME).clear();
      await txDone(tx);
    } catch {
      // Best-effort cleanup
    }
  }
}

export interface SaveSessionSnapshotInput {
  messages: Message[];
  pendingToolCalls?: Map<string, ToolCallState> | Array<[string, ToolCallState]>;
  plan?: PlanEntry[];
  usage?: UsageUpdate | null;
  configOptions?: SessionConfigOption[];
  availableCommands?: AvailableCommand[];
  syncCursor: SessionSyncCursor | null;
  cwd?: string;
}

export async function saveSessionSnapshot(
  sessionId: SessionId,
  input: SaveSessionSnapshotInput,
): Promise<boolean> {
  if (!sessionId || sessionId.startsWith('draft:')) return false;
  if (!isValidSyncCursor(input.syncCursor) || input.messages.length === 0) {
    return false;
  }

  const pendingToolCalls: Array<[string, ToolCallState]> =
    input.pendingToolCalls instanceof Map
      ? Array.from(input.pendingToolCalls.entries())
      : Array.isArray(input.pendingToolCalls)
        ? input.pendingToolCalls
        : [];

  const record: CachedSessionSnapshot = {
    version: SNAPSHOT_SCHEMA_VERSION,
    sessionId,
    cwd: input.cwd,
    messages: input.messages,
    pendingToolCalls,
    plan: input.plan ?? [],
    usage: input.usage ?? null,
    configOptions: input.configOptions ?? [],
    availableCommands: input.availableCommands ?? [],
    syncCursor: input.syncCursor,
    savedAt: Date.now(),
    approxBytes: 0,
  };

  let serializedLen = 0;
  try {
    serializedLen = JSON.stringify(record).length;
  } catch {
    return false;
  }
  record.approxBytes = serializedLen;

  if (serializedLen > MAX_SNAPSHOT_BYTES) {
    // Remove any older snapshot so reload never hydrates a stale smaller copy.
    await deleteSessionSnapshot(sessionId);
    return false;
  }

  const db = await openCacheDb();
  if (!db) return false;

  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(record);
    scheduleEvictOldestByIndex(store, MAX_CACHED_SESSIONS, new Set([sessionId]));
    await txDone(tx);
    return true;
  } catch {
    return false;
  }
}

/** Synchronous check for whether IndexedDB hydration could apply to `sessionId`. */
export function canHydrateSessionFromCache(sessionId: SessionId): boolean {
  if (!sessionId || sessionId.startsWith('draft:')) return false;
  if (idbDisabled || !getIdbFactory()) return false;
  const existing = sessionStore.getState().sessions.get(sessionId);
  if (existing && (existing.messages.length > 0 || existing.isLoadingHistory || existing.isSyncing)) {
    return false;
  }
  return true;
}

/**
 * Hydrate a session's messages and `syncCursor` from IndexedDB if the in-memory
 * `sessionStore` does not yet hold messages for it. Safe to call repeatedly.
 */
export async function hydrateSessionFromCache(sessionId: SessionId): Promise<boolean> {
  if (!canHydrateSessionFromCache(sessionId)) return false;

  const inFlight = inFlightHydrations.get(sessionId);
  if (inFlight) return inFlight;

  const promise = (async () => {
    const snap = await loadSessionSnapshot(sessionId);
    if (!snap) return false;
    return sessionStore.getState().hydrateSessionSnapshot(sessionId, snap);
  })().finally(() => {
    inFlightHydrations.delete(sessionId);
  });

  inFlightHydrations.set(sessionId, promise);
  return promise;
}

function buildSessionFingerprint(sessionId: SessionId): string | null {
  const data = sessionStore.getState().sessions.get(sessionId);
  if (!data || !data.syncCursor || data.messages.length === 0) return null;
  if (data.isLoadingHistory || data.isSyncing) return null;
  // Windowed-history sessions use lazy per-round caching on scroll-up / jump
  // instead of eager full-transcript snapshot syncing.
  if (data.turnIndex.length > 0 || data.loadedFromRound > 0) return null;
  const lastMsg = data.messages[data.messages.length - 1];
  const lastPartCount = lastMsg?.parts.length ?? 0;
  return [
    data.syncCursor.epoch,
    data.syncCursor.generation,
    data.syncCursor.seq,
    data.messages.length,
    lastMsg?.id ?? '',
    lastPartCount,
    data.isStreaming ? 1 : 0,
  ].join(':');
}

/**
 * Background hook that persists recent sessions (with their `syncCursor`) into
 * IndexedDB using debounced writes so page refreshes and network drops render
 * immediately and pull only missed incremental deltas.
 */
export function useSessionSnapshotPersistence(): void {
  useEffect(() => {
    if (!getIdbFactory()) return;

    const lastSavedFingerprint = new Map<SessionId, string>();
    const prevStreaming = new Map<SessionId, boolean>();
    const timers = new Map<SessionId, ReturnType<typeof setTimeout>>();

    const flushSession = (sessionId: SessionId) => {
      const existingTimer = timers.get(sessionId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        timers.delete(sessionId);
      }
      // Flush any buffered 16ms text chunks before snapshotting so persisted
      // `messages` are never behind `syncCursor.seq`.
      flushSessionChunkBatcher(sessionId);
      const fp = buildSessionFingerprint(sessionId);
      if (!fp || lastSavedFingerprint.get(sessionId) === fp) return;
      const data = sessionStore.getState().sessions.get(sessionId);
      if (!data || !data.syncCursor || data.messages.length === 0) return;
      if (data.isLoadingHistory || data.isSyncing) return;

      lastSavedFingerprint.set(sessionId, fp);
      void saveSessionSnapshot(sessionId, {
        messages: data.messages,
        pendingToolCalls: data.pendingToolCalls,
        plan: data.plan,
        usage: data.usage,
        configOptions: data.configOptions,
        availableCommands: data.availableCommands,
        syncCursor: data.syncCursor,
      });
    };

    const scheduleSave = (sessionId: SessionId, delayMs: number) => {
      const prevTimer = timers.get(sessionId);
      if (prevTimer) clearTimeout(prevTimer);
      timers.set(
        sessionId,
        setTimeout(() => {
          timers.delete(sessionId);
          flushSession(sessionId);
        }, delayMs),
      );
    };

    const flushAllPending = () => {
      for (const sid of Array.from(timers.keys())) {
        flushSession(sid);
      }
    };

    const unsub = sessionStore.subscribe((state) => {
      for (const [sid, data] of state.sessions) {
        if (sid.startsWith('draft:')) continue;
        const wasStreaming = prevStreaming.get(sid) ?? false;
        prevStreaming.set(sid, data.isStreaming);

        const fp = buildSessionFingerprint(sid);
        if (!fp || lastSavedFingerprint.get(sid) === fp) continue;

        const justFinishedStreaming = wasStreaming && !data.isStreaming;
        scheduleSave(sid, justFinishedStreaming ? TURN_END_SAVE_DEBOUNCE_MS : IDLE_SAVE_DEBOUNCE_MS);
      }

      // Clean up tracking maps for removed sessions
      for (const sid of Array.from(prevStreaming.keys())) {
        if (!state.sessions.has(sid)) {
          prevStreaming.delete(sid);
          lastSavedFingerprint.delete(sid);
          const timer = timers.get(sid);
          if (timer) {
            clearTimeout(timer);
            timers.delete(sid);
          }
        }
      }
    });

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushAllPending();
      }
    };

    const onPageHide = () => {
      flushAllPending();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }

    return () => {
      unsub();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      flushAllPending();
    };
  }, []);
}
