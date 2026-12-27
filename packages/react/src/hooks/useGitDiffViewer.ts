import { create } from 'zustand';
import { resolveFileViewerSessionKey, DEFAULT_FILE_VIEWER_SESSION_KEY } from '@acp-components/core';
import type { HostGitDiff } from '../context/PlatformContext';

export interface ActiveGitDiff extends HostGitDiff {
  cwd: string;
}

interface SessionGitDiffSnapshot {
  activeDiff: ActiveGitDiff | null;
  loading: boolean;
  error: string | null;
}

function isEmptyDiff(snap: SessionGitDiffSnapshot): boolean {
  return !snap.activeDiff && !snap.loading && !snap.error;
}

interface GitDiffViewerStore {
  activeSessionId: string;
  sessions: Record<string, SessionGitDiffSnapshot>;
  activeDiff: ActiveGitDiff | null;
  loading: boolean;
  error: string | null;
  setSessionContext: (sessionId?: string | null) => void;
  migrateSession: (fromSessionId: string, toSessionId: string) => void;
  removeSession: (sessionId: string) => void;
  setDiff: (diff: ActiveGitDiff | null, targetSessionId?: string) => void;
  setLoading: (loading: boolean, targetSessionId?: string) => void;
  setError: (error: string | null, targetSessionId?: string) => void;
  closeDiff: () => void;
}

export const gitDiffViewerStore = create<GitDiffViewerStore>((set) => ({
  activeSessionId: DEFAULT_FILE_VIEWER_SESSION_KEY,
  sessions: {},
  activeDiff: null,
  loading: false,
  error: null,

  setSessionContext: (sessionId) => {
    const nextKey = resolveFileViewerSessionKey(sessionId);
    set((state) => {
      if (state.activeSessionId === nextKey) return state;
      const nextSessions = { ...state.sessions };
      const current: SessionGitDiffSnapshot = {
        activeDiff: state.activeDiff,
        loading: state.loading,
        error: state.error,
      };
      if (isEmptyDiff(current)) {
        delete nextSessions[state.activeSessionId];
      } else {
        nextSessions[state.activeSessionId] = current;
      }

      const incoming = nextSessions[nextKey];
      delete nextSessions[nextKey];

      return {
        activeSessionId: nextKey,
        sessions: nextSessions,
        activeDiff: incoming?.activeDiff ?? null,
        loading: incoming?.loading ?? false,
        error: incoming?.error ?? null,
      };
    });
  },

  migrateSession: (fromSessionId, toSessionId) => {
    const fromKey = resolveFileViewerSessionKey(fromSessionId);
    const toKey = resolveFileViewerSessionKey(toSessionId);
    if (fromKey === toKey) return;
    set((state) => {
      if (state.activeSessionId === fromKey) {
        const nextSessions = { ...state.sessions };
        delete nextSessions[fromKey];
        delete nextSessions[toKey];
        return { activeSessionId: toKey, sessions: nextSessions };
      }
      const source = state.sessions[fromKey];
      if (!source) return state;
      const nextSessions = { ...state.sessions };
      delete nextSessions[fromKey];
      if (state.activeSessionId === toKey) {
        return {
          sessions: nextSessions,
          activeDiff: source.activeDiff,
          loading: source.loading,
          error: source.error,
        };
      }
      nextSessions[toKey] = source;
      return { sessions: nextSessions };
    });
  },

  removeSession: (sessionId) => {
    const key = resolveFileViewerSessionKey(sessionId);
    set((state) => {
      if (state.activeSessionId === key) {
        const nextSessions = { ...state.sessions };
        delete nextSessions[key];
        return {
          sessions: nextSessions,
          activeDiff: null,
          loading: false,
          error: null,
        };
      }
      if (!Object.prototype.hasOwnProperty.call(state.sessions, key)) return state;
      const nextSessions = { ...state.sessions };
      delete nextSessions[key];
      return { sessions: nextSessions };
    });
  },

  setDiff: (activeDiff, targetSessionId) =>
    set((state) => {
      const targetKey =
        targetSessionId !== undefined
          ? resolveFileViewerSessionKey(targetSessionId)
          : state.activeSessionId;
      if (targetKey === state.activeSessionId) {
        return { activeDiff, loading: false, error: null };
      }
      const nextSessions = { ...state.sessions };
      if (!activeDiff) {
        delete nextSessions[targetKey];
      } else {
        nextSessions[targetKey] = { activeDiff, loading: false, error: null };
      }
      return { sessions: nextSessions };
    }),

  setLoading: (loading, targetSessionId) =>
    set((state) => {
      const targetKey =
        targetSessionId !== undefined
          ? resolveFileViewerSessionKey(targetSessionId)
          : state.activeSessionId;
      if (targetKey === state.activeSessionId) {
        return { loading, error: null };
      }
      const prev = state.sessions[targetKey] ?? { activeDiff: null, loading: false, error: null };
      return {
        sessions: {
          ...state.sessions,
          [targetKey]: { ...prev, loading, error: null },
        },
      };
    }),

  setError: (error, targetSessionId) =>
    set((state) => {
      const targetKey =
        targetSessionId !== undefined
          ? resolveFileViewerSessionKey(targetSessionId)
          : state.activeSessionId;
      if (targetKey === state.activeSessionId) {
        return { error, loading: false };
      }
      const prev = state.sessions[targetKey] ?? { activeDiff: null, loading: false, error: null };
      return {
        sessions: {
          ...state.sessions,
          [targetKey]: { ...prev, error, loading: false },
        },
      };
    }),

  closeDiff: () => set({ activeDiff: null, loading: false, error: null }),
}));
