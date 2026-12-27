import { createStore } from 'zustand/vanilla';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Reader injected from `Platform.readFileContent` (host native capability). */
export type FileContentReader = (path: string) => Promise<string>;

/**
 * Optional host delegate. When set (e.g. `Platform.onOpenFile`), the built-in
 * FileViewer is bypassed — `openFile` forwards to this instead of opening a tab.
 */
export type FileOpenDelegate = (path: string, line?: number | null) => void;

export interface OpenFileEntry {
  /** Absolute file path */
  path: string;
  /** File content (empty while loading) */
  content: string;
  /** Detected language for syntax highlighting */
  language: string;
  /** Whether content is currently being fetched */
  loading: boolean;
  /** Error message if content fetch failed */
  error: string | null;
}

export interface SessionFileViewerSnapshot {
  openFiles: OpenFileEntry[];
  activeFilePath: string | null;
  dirtyContents: Record<string, string>;
}

export const DEFAULT_FILE_VIEWER_SESSION_KEY = '__global__';

const migratedSessionTargets = new Map<string, string>();

export function resolveFileViewerSessionKey(sessionId?: string | null): string {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  return trimmed || DEFAULT_FILE_VIEWER_SESSION_KEY;
}

function resolveMigratedKey(key: string): string {
  let cur = key;
  for (let i = 0; i < 4; i++) {
    const next = migratedSessionTargets.get(cur);
    if (!next || next === cur) break;
    cur = next;
  }
  return cur;
}

function isEmptySnapshot(snap: SessionFileViewerSnapshot): boolean {
  return (
    snap.openFiles.length === 0 &&
    snap.activeFilePath === null &&
    Object.keys(snap.dirtyContents).length === 0
  );
}

function applyFileContentToSlice(
  slice: SessionFileViewerSnapshot,
  path: string,
  content: string,
): SessionFileViewerSnapshot {
  const openFiles = slice.openFiles.map((f) =>
    f.path === path ? { ...f, content, loading: false, error: null } : f,
  );
  if (
    Object.prototype.hasOwnProperty.call(slice.dirtyContents, path) &&
    slice.dirtyContents[path] === content
  ) {
    const nextDirty = { ...slice.dirtyContents };
    delete nextDirty[path];
    return { ...slice, openFiles, dirtyContents: nextDirty };
  }
  return { ...slice, openFiles };
}

function applyFileErrorToSlice(
  slice: SessionFileViewerSnapshot,
  path: string,
  error: string,
): SessionFileViewerSnapshot {
  return {
    ...slice,
    openFiles: slice.openFiles.map((f) =>
      f.path === path ? { ...f, error, loading: false } : f,
    ),
  };
}

/**
 * Pure data + atomic setters for the file viewer. Business orchestration
 * (host delegation, async content fetch, concurrency guard) lives in
 * `actions/fileViewer.ts` — NOT here. Mirrors the fileTreeStore split
 * (store = data box, actions = orchestration).
 *
 * Top-level `openFiles`, `activeFilePath`, `revealLine`, and `dirtyContents`
 * always represent the currently active session (`activeSessionId`), while
 * inactive sessions' snapshots live in `sessions`.
 */
export interface FileViewerState {
  /** Session key owning the currently exposed top-level viewer state */
  activeSessionId: string;
  /** Snapshots for inactive sessions (keyed by resolved session id) */
  sessions: Record<string, SessionFileViewerSnapshot>;
  /** List of open file tabs for the active session */
  openFiles: OpenFileEntry[];
  /** Currently active (visible) file path for the active session, or `null` */
  activeFilePath: string | null;
  /** Line number to reveal in the editor (consumed after use) */
  revealLine: number | null;
  /** Unsaved dirty editor contents for the active session, keyed by absolute file path. */
  dirtyContents: Record<string, string>;
  /** Injected content reader (`Platform.readFileContent`). Required to fetch content. */
  fileContentReader: FileContentReader | null;
  /** Injected host delegate (`Platform.onOpenFile`). When set, opening is delegated to the host. */
  fileOpenDelegate: FileOpenDelegate | null;

  /** Register the content reader (called automatically by the platform driver). */
  setFileContentReader: (reader: FileContentReader | null) => void;
  /** Register the host open delegate (called automatically by the platform driver). */
  setFileOpenDelegate: (delegate: FileOpenDelegate | null) => void;

  /** Switch the active session context, preserving the outgoing session's tabs & dirty edits. */
  setSessionContext: (sessionId?: string | null) => void;
  /** Move viewer state when a draft session materializes into a real session id. */
  migrateSession: (fromSessionId: string, toSessionId: string) => void;
  /** Drop viewer state for a closed/deleted/discarded session. */
  removeSession: (sessionId: string) => void;
  /** Return true if the active session or any background session has unsaved edits. */
  hasAnyDirtyContents: () => boolean;

  /** Add a new tab in loading state, or refresh an existing one to loading. Does NOT fetch content. */
  addTab: (path: string, language: string) => void;
  /** Activate a tab by path. The tab must already exist (add via `addTab` first). */
  setActiveFilePath: (path: string) => void;
  /** Remove a tab; if it was active, switches active to the adjacent tab. */
  closeTab: (path: string) => void;
  /** Set the line to reveal (consumed by the editor via `clearRevealLine`). */
  setRevealLine: (line: number | null) => void;
  /** Clear the reveal line after it has been consumed. */
  clearRevealLine: () => void;
  /** Populate a tab's content after a successful fetch (clears loading/error). */
  setFileContent: (path: string, content: string, targetSessionId?: string) => void;
  /** Mark a tab's content fetch as failed. */
  setFileError: (path: string, error: string, targetSessionId?: string) => void;
  /** Record unsaved editor content for a file path so it survives view switches/unmounts. */
  setDirtyContent: (path: string, content: string) => void;
  /** Clear unsaved dirty content for a file path (e.g. after save or revert). */
  clearDirtyContent: (path: string) => void;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const fileViewerStore = createStore<FileViewerState>((set, get) => ({
  activeSessionId: DEFAULT_FILE_VIEWER_SESSION_KEY,
  sessions: {},
  openFiles: [],
  activeFilePath: null,
  revealLine: null,
  dirtyContents: {},
  fileContentReader: null,
  fileOpenDelegate: null,

  setFileContentReader: (reader) =>
    set((state) =>
      state.fileContentReader === reader
        ? state
        : { fileContentReader: reader },
    ),

  setFileOpenDelegate: (delegate) =>
    set((state) =>
      state.fileOpenDelegate === delegate
        ? state
        : { fileOpenDelegate: delegate },
    ),

  setSessionContext: (sessionId) => {
    const nextKey = resolveFileViewerSessionKey(sessionId);
    set((state) => {
      if (state.activeSessionId === nextKey) return state;
      const nextSessions = { ...state.sessions };
      const currentSnapshot: SessionFileViewerSnapshot = {
        openFiles: state.openFiles,
        activeFilePath: state.activeFilePath,
        dirtyContents: state.dirtyContents,
      };
      if (isEmptySnapshot(currentSnapshot)) {
        delete nextSessions[state.activeSessionId];
      } else {
        nextSessions[state.activeSessionId] = currentSnapshot;
      }

      const incoming = nextSessions[nextKey];
      delete nextSessions[nextKey];

      return {
        activeSessionId: nextKey,
        sessions: nextSessions,
        openFiles: incoming?.openFiles ?? [],
        activeFilePath: incoming?.activeFilePath ?? null,
        dirtyContents: incoming?.dirtyContents ?? {},
        revealLine: null,
      };
    });
  },

  migrateSession: (fromSessionId, toSessionId) => {
    const fromKey = resolveFileViewerSessionKey(fromSessionId);
    const toKey = resolveFileViewerSessionKey(toSessionId);
    if (fromKey === toKey) return;
    migratedSessionTargets.set(fromKey, toKey);
    if (migratedSessionTargets.size > 64) {
      const oldest = migratedSessionTargets.keys().next().value;
      if (oldest) migratedSessionTargets.delete(oldest);
    }
    set((state) => {
      if (state.activeSessionId === fromKey) {
        const nextSessions = { ...state.sessions };
        delete nextSessions[fromKey];
        delete nextSessions[toKey];
        return {
          activeSessionId: toKey,
          sessions: nextSessions,
        };
      }
      const source = state.sessions[fromKey];
      if (!source) return state;
      const nextSessions = { ...state.sessions };
      delete nextSessions[fromKey];
      if (state.activeSessionId === toKey) {
        return {
          sessions: nextSessions,
          openFiles: source.openFiles,
          activeFilePath: source.activeFilePath,
          dirtyContents: source.dirtyContents,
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
          openFiles: [],
          activeFilePath: null,
          revealLine: null,
          dirtyContents: {},
        };
      }
      if (!Object.prototype.hasOwnProperty.call(state.sessions, key)) return state;
      const nextSessions = { ...state.sessions };
      delete nextSessions[key];
      return { sessions: nextSessions };
    });
  },

  hasAnyDirtyContents: () => {
    const state = get();
    if (Object.keys(state.dirtyContents).length > 0) return true;
    for (const snap of Object.values(state.sessions)) {
      if (Object.keys(snap.dirtyContents).length > 0) return true;
    }
    return false;
  },

  addTab: (path, language) => {
    set((state) => {
      const existing = state.openFiles.find((f) => f.path === path);
      if (existing) {
        // Refresh language / reset to loading
        return {
          openFiles: state.openFiles.map((f) =>
            f.path === path
              ? { ...f, language, loading: true, error: null }
              : f,
          ),
        };
      }
      const entry: OpenFileEntry = {
        path,
        content: '',
        language,
        loading: true,
        error: null,
      };
      return { openFiles: [...state.openFiles, entry] };
    });
  },

  setActiveFilePath: (path) =>
    set((state) =>
      state.activeFilePath === path ? state : { activeFilePath: path },
    ),

  closeTab: (path) => {
    set((state) => {
      const idx = state.openFiles.findIndex((f) => f.path === path);
      if (idx === -1) return state;

      const next = state.openFiles.filter((f) => f.path !== path);

      // If closing the active tab, switch to adjacent
      let activeFilePath = state.activeFilePath;
      if (activeFilePath === path) {
        if (next.length === 0) {
          activeFilePath = null;
        } else {
          // Prefer the tab to the right, fall back to left
          const newIdx = Math.min(idx, next.length - 1);
          activeFilePath = next[newIdx].path;
        }
      }

      if (Object.prototype.hasOwnProperty.call(state.dirtyContents, path)) {
        const nextDirty = { ...state.dirtyContents };
        delete nextDirty[path];
        return { openFiles: next, activeFilePath, dirtyContents: nextDirty };
      }

      return { openFiles: next, activeFilePath };
    });
  },

  setRevealLine: (line) => set({ revealLine: line }),

  clearRevealLine: () =>
    set((state) => (state.revealLine === null ? state : { revealLine: null })),

  setFileContent: (path, content, targetSessionId) => {
    set((state) => {
      const targetKey =
        targetSessionId !== undefined
          ? resolveMigratedKey(resolveFileViewerSessionKey(targetSessionId))
          : state.activeSessionId;
      if (targetKey === state.activeSessionId) {
        const updated = applyFileContentToSlice(
          {
            openFiles: state.openFiles,
            activeFilePath: state.activeFilePath,
            dirtyContents: state.dirtyContents,
          },
          path,
          content,
        );
        return { openFiles: updated.openFiles, dirtyContents: updated.dirtyContents };
      }
      const bg = state.sessions[targetKey];
      if (!bg) return state;
      return {
        sessions: {
          ...state.sessions,
          [targetKey]: applyFileContentToSlice(bg, path, content),
        },
      };
    });
  },

  setFileError: (path, error, targetSessionId) => {
    set((state) => {
      const targetKey =
        targetSessionId !== undefined
          ? resolveMigratedKey(resolveFileViewerSessionKey(targetSessionId))
          : state.activeSessionId;
      if (targetKey === state.activeSessionId) {
        const updated = applyFileErrorToSlice(
          {
            openFiles: state.openFiles,
            activeFilePath: state.activeFilePath,
            dirtyContents: state.dirtyContents,
          },
          path,
          error,
        );
        return { openFiles: updated.openFiles };
      }
      const bg = state.sessions[targetKey];
      if (!bg) return state;
      return {
        sessions: {
          ...state.sessions,
          [targetKey]: applyFileErrorToSlice(bg, path, error),
        },
      };
    });
  },

  setDirtyContent: (path, content) =>
    set((state) =>
      Object.prototype.hasOwnProperty.call(state.dirtyContents, path) &&
      state.dirtyContents[path] === content
        ? state
        : { dirtyContents: { ...state.dirtyContents, [path]: content } },
    ),

  clearDirtyContent: (path) =>
    set((state) => {
      if (!Object.prototype.hasOwnProperty.call(state.dirtyContents, path)) return state;
      const nextDirty = { ...state.dirtyContents };
      delete nextDirty[path];
      return { dirtyContents: nextDirty };
    }),
}));
