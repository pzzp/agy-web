import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PlatformStorage, SessionId } from '@acp-components/core';
import { usePlatform } from '../context/PlatformContext';

const DRAFTS_KEY = 'composer-drafts';
const HISTORY_KEY = 'composer-history';
const LOCAL_FALLBACK_DRAFTS_KEY = 'acp:composer:composer-drafts';
const HISTORY_LIMIT = 50;
const SAVE_DEBOUNCE_MS = 500;

export interface ComposerAttachedFile {
  id: string;
  file: File;
  previewUrl: string | null;
  source?: 'paste' | 'upload';
}

let attachedFileSeq = 0;

export function createAttachedFile(
  file: File,
  source: 'paste' | 'upload' = 'upload',
  previewUrl: string | null = null,
): ComposerAttachedFile {
  return {
    id: `att-${Date.now()}-${++attachedFileSeq}`,
    file,
    previewUrl,
    source,
  };
}

// Module-level caches shared across hook instances (drafts survive view
// switches, history survives session switches, attachments stay isolated per session).
let draftsCache: Record<string, string> = {};
const dirtyDraftKeys = new Set<string>();
let historyCache: string[] = [];
let preHydrateHistoryCount = 0;
let isHydrated = false;
let hydratePromise: Promise<void> | null = null;
let globalDraftTimer: ReturnType<typeof setTimeout> | null = null;
let hasPendingDraftFlush = false;
let lastStorageRef: PlatformStorage | null = null;
const sessionAttachmentsCache = new Map<string, ComposerAttachedFile[]>();

function mergeHistory(base: string[], extra: string[]): string[] {
  const merged: string[] = [];
  for (const item of [...base, ...extra]) {
    if (typeof item !== 'string' || !item.trim()) continue;
    if (merged.length > 0 && merged[merged.length - 1] === item) continue;
    merged.push(item);
  }
  return merged.length > HISTORY_LIMIT ? merged.slice(merged.length - HISTORY_LIMIT) : merged;
}

function flushDraftsNow(storage?: PlatformStorage | null, syncFallback = false): void {
  if (globalDraftTimer !== null) {
    clearTimeout(globalDraftTimer);
    globalDraftTimer = null;
  }
  if (!isHydrated || !hasPendingDraftFlush) return;
  hasPendingDraftFlush = false;

  const serialized = JSON.stringify(draftsCache);
  const target = storage ?? lastStorageRef;
  if (syncFallback && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LOCAL_FALLBACK_DRAFTS_KEY, serialized);
    } catch {
      // Ignore storage errors
    }
  }
  if (target) {
    void target.setItem(DRAFTS_KEY, serialized).catch(() => {});
  }
}

function scheduleDraftPersist(storage?: PlatformStorage | null): void {
  if (storage) lastStorageRef = storage;
  hasPendingDraftFlush = true;
  if (!isHydrated) {
    // Wait for hydration to settle so we never overwrite persisted drafts with
    // an incomplete pre-hydration cache.
    return;
  }
  if (globalDraftTimer !== null) {
    clearTimeout(globalDraftTimer);
  }
  globalDraftTimer = setTimeout(() => {
    globalDraftTimer = null;
    flushDraftsNow(lastStorageRef, false);
  }, SAVE_DEBOUNCE_MS);
}

function hydrate(storage: PlatformStorage): Promise<void> {
  lastStorageRef = storage;
  if (!hydratePromise) {
    hydratePromise = (async () => {
      const [rawDrafts, rawHistory] = await Promise.all([
        storage.getItem(DRAFTS_KEY).catch(() => null),
        storage.getItem(HISTORY_KEY).catch(() => null),
      ]);

      // Separate try/catch blocks so corrupt drafts JSON never wipes history and vice versa.
      const parsedDrafts: Record<string, string> = {};
      if (rawDrafts) {
        try {
          const obj = JSON.parse(rawDrafts);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            for (const [k, v] of Object.entries(obj)) {
              if (typeof v === 'string' && v.length > 0) {
                parsedDrafts[k] = v;
              }
            }
          }
        } catch {
          // Ignore corrupt drafts payload
        }
      }

      let parsedHistory: string[] = [];
      if (rawHistory) {
        try {
          const arr = JSON.parse(rawHistory);
          if (Array.isArray(arr)) {
            parsedHistory = arr.filter(
              (v): v is string => typeof v === 'string' && v.trim().length > 0,
            );
          }
        } catch {
          // Ignore corrupt history payload
        }
      }

      // Merge remote drafts with any early edits/clears that landed before hydration settled.
      const mergedDrafts: Record<string, string> = { ...parsedDrafts };
      for (const key of dirtyDraftKeys) {
        const val = draftsCache[key];
        if (val && val.length > 0) {
          mergedDrafts[key] = val;
        } else {
          delete mergedDrafts[key];
        }
      }
      dirtyDraftKeys.clear();
      draftsCache = mergedDrafts;

      // Merge stored history with any prompts sent before hydration settled.
      const earlyHistory = historyCache;
      const hadEarlyHistory = preHydrateHistoryCount > 0;
      preHydrateHistoryCount = 0;
      historyCache = mergeHistory(parsedHistory, earlyHistory);

      isHydrated = true;

      if (hasPendingDraftFlush) {
        flushDraftsNow(storage, false);
      }
      if (hadEarlyHistory) {
        void storage.setItem(HISTORY_KEY, JSON.stringify(historyCache)).catch(() => {});
      }
    })();
  }
  return hydratePromise;
}

export function getComposerDraft(sessionId: SessionId | null | undefined): string {
  if (!sessionId) return '';
  return draftsCache[sessionId] ?? '';
}

export function clearComposerDraft(sessionId: SessionId | null | undefined): void {
  if (!sessionId) return;
  if (sessionId in draftsCache) {
    const next = { ...draftsCache };
    delete next[sessionId];
    draftsCache = next;
    scheduleDraftPersist(lastStorageRef);
  }
  dirtyDraftKeys.delete(sessionId);
}

export function seedComposerDraft(sessionId: SessionId, text: string): void {
  if (text.length > 0) {
    draftsCache = { ...draftsCache, [sessionId]: text };
  } else if (sessionId in draftsCache) {
    const next = { ...draftsCache };
    delete next[sessionId];
    draftsCache = next;
  }
  if (!isHydrated) {
    dirtyDraftKeys.add(sessionId);
    hasPendingDraftFlush = true;
    return;
  }
  hasPendingDraftFlush = true;
  if (lastStorageRef) {
    flushDraftsNow(lastStorageRef, false);
  }
}

export function getSessionAttachments(
  sessionId: SessionId | null | undefined,
): ComposerAttachedFile[] {
  if (!sessionId) return [];
  return sessionAttachmentsCache.get(sessionId) ?? [];
}

export function setSessionAttachments(
  sessionId: SessionId | null | undefined,
  files: ComposerAttachedFile[],
): void {
  if (!sessionId) return;
  if (files.length === 0) {
    sessionAttachmentsCache.delete(sessionId);
  } else {
    sessionAttachmentsCache.set(sessionId, files);
  }
}

export function __resetComposerStorageForTests(): void {
  if (globalDraftTimer !== null) {
    clearTimeout(globalDraftTimer);
    globalDraftTimer = null;
  }
  draftsCache = {};
  dirtyDraftKeys.clear();
  historyCache = [];
  preHydrateHistoryCount = 0;
  isHydrated = false;
  hydratePromise = null;
  hasPendingDraftFlush = false;
  lastStorageRef = null;
  sessionAttachmentsCache.clear();
}

/**
 * Per-session composer persistence: draft text + prompt history.
 *
 * - Drafts are keyed by sessionId and auto-saved to `platform.storage('composer')`.
 * - History keeps the last 50 sent prompts (oldest → newest) for ↑/↓ recall.
 */
export function useComposerStorage(sessionId: SessionId | null): {
  draft: string;
  setDraft: (value: string) => void;
  history: string[];
  pushHistory: (text: string) => void;
  hydrated: boolean;
} {
  const { storage } = usePlatform();
  const composerStorage = useMemo(() => storage('composer'), [storage]);

  const [prevSessionId, setPrevSessionId] = useState(sessionId);
  const [draft, setDraftState] = useState(() =>
    sessionId ? (draftsCache[sessionId] ?? '') : '',
  );
  const [history, setHistory] = useState<string[]>(() => historyCache);
  const [hydrated, setHydrated] = useState(() => isHydrated);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  // Synchronously swap draft when sessionId changes during render (matching
  // ChatComposer's session-switch pattern) so consumers never observe the
  // previous session's draft under the new sessionId on the first render.
  let syncedDraft = draft;
  if (prevSessionId !== sessionId) {
    syncedDraft = sessionId ? (draftsCache[sessionId] ?? '') : '';
    setPrevSessionId(sessionId);
    setDraftState(syncedDraft);
  }

  // Hydrate once on mount (batch draft load with hydrated flip to avoid race with composerInsert).
  useEffect(() => {
    let cancelled = false;
    hydrate(composerStorage)
      .then(() => {
        if (cancelled) return;
        const sid = sessionIdRef.current;
        setDraftState(sid ? (draftsCache[sid] ?? '') : '');
        setHistory(historyCache);
        setHydrated(true);
      })
      .catch(() => {
        if (!cancelled) setHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, [composerStorage]);

  // Flush any pending debounced drafts on unmount and on page unload/hide.
  useEffect(() => {
    if (typeof window === 'undefined') {
      return () => {
        flushDraftsNow(composerStorage, false);
      };
    }
    const handleUnload = () => {
      flushDraftsNow(composerStorage, true);
    };
    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('pagehide', handleUnload);
    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      window.removeEventListener('pagehide', handleUnload);
      flushDraftsNow(composerStorage, false);
    };
  }, [composerStorage]);

  const setDraft = useCallback(
    (value: string) => {
      setDraftState(value);
      if (!sessionId) return;
      if (value.length > 0) {
        draftsCache = { ...draftsCache, [sessionId]: value };
      } else if (sessionId in draftsCache) {
        const next = { ...draftsCache };
        delete next[sessionId];
        draftsCache = next;
      }
      if (!isHydrated) {
        dirtyDraftKeys.add(sessionId);
      }
      scheduleDraftPersist(composerStorage);
    },
    [sessionId, composerStorage],
  );

  const pushHistory = useCallback(
    (text: string) => {
      if (!text.trim()) return;
      const prev = historyCache;
      // Skip duplicates at the tail.
      if (prev.length > 0 && prev[prev.length - 1] === text) {
        setHistory(prev);
        return;
      }
      const next = [...prev, text];
      if (next.length > HISTORY_LIMIT) next.shift();
      historyCache = next;
      setHistory(next);
      if (isHydrated) {
        composerStorage.setItem(HISTORY_KEY, JSON.stringify(next)).catch(() => {});
      } else {
        preHydrateHistoryCount += 1;
      }
    },
    [composerStorage],
  );

  return { draft: syncedDraft, setDraft, history, pushHistory, hydrated };
}