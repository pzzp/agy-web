import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
// @ts-expect-error Vite worker imports — types not available for ?worker suffix
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
// @ts-expect-error Vite worker imports
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
// @ts-expect-error Vite worker imports
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
// @ts-expect-error Vite worker imports
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
// @ts-expect-error Vite worker imports
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

// Monaco requires MonacoEnvironment.getWorker to spawn language-specific web workers.
// @ts-expect-error Monaco global worker environment — typed by monaco-editor, not available here
self.MonacoEnvironment = {
  getWorker(_: string, label: string) {
    switch (label) {
      case 'json':
        return new jsonWorker();
      case 'css':
      case 'scss':
      case 'less':
        return new cssWorker();
      case 'html':
      case 'handlebars':
      case 'razor':
        return new htmlWorker();
      case 'typescript':
      case 'javascript':
        return new tsWorker();
      default:
        return new editorWorker();
    }
  },
};

import { syncOrLoadSession, acpStore, sessionStore, fileViewerStore } from '@acp-components/core';
import type { AgentConfig } from '@acp-components/core';
import {
  AcpApp,
  LoginDialog,
  QUICK_CHAT_DRAFT_ID,
  ShareViewer,
  SIDEBAR_VIEW_NEW_SESSION,
  SIDEBAR_VIEW_SESSIONS,
  WorkbenchShell,
  deleteUiCookie,
  dispatcherStore,
  ensureQuickChatDraft,
  findManagedTaskBySessionId,
  getUiCookie,
  hydrateSessionFromCache,
  isDispatcherSessionId,
  isDispatcherWorkspace,
  isQuickChatSessionId,
  isQuickChatWorkspace,
  prefetchSessionRuntime,
  prepareQuickChatSession,
  quickChatStore,
  readCachedQuickChatState,
  setUiCookie,
  useAcpContext,
  useAcpStore,
  useI18n,
  usePlatform,
  useSessions,
  workbenchUiStore,
  writeUiPref,
} from '@acp-components/react';
import type { HostAgyBootstrapStatus, Platform, SidebarViewId } from '@acp-components/react';
import { AgyOnboardingOverlay } from './AgyOnboardingOverlay';
import { createWebPlatform, normalizeWorkspacePath } from './webPlatform';

const LAST_SESSION_KEY = 'acp:last-session-id';
const LAST_SESSION_META_KEY = 'acp:last-session-meta';
const LAST_SESSION_COOKIE = 'acp_last_session';
const CACHED_WORKSPACE_SESSIONS_KEY = 'acp:cached-workspace-sessions';
const MAX_CACHED_WORKSPACE_SESSIONS = 250;
const SIDEBAR_WIDTH_COOKIE = 'acp_sidebar_width';
const SIDEBAR_WIDTH_STORAGE_KEY = 'acp:ui:sidebar-width';

function readPrefWithFallback(
  cookieName: string,
  localKey: string,
  validate?: (value: string) => boolean,
): string | null {
  const fromCookie = getUiCookie(cookieName);
  if (fromCookie && (!validate || validate(fromCookie))) {
    return fromCookie;
  }
  try {
    const fromStorage = window.localStorage.getItem(localKey);
    if (fromStorage && (!validate || validate(fromStorage))) {
      return fromStorage;
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

const writePrefWithFallback = writeUiPref;

const isValidTheme = (value: string): boolean => value === 'light' || value === 'dark';
const isValidSidebarWidth = (value: string): boolean => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 180 && parsed <= 480;
};

// Pre-apply persisted theme & typography preferences before React mounts to prevent flash.
(() => {
  const savedTheme = readPrefWithFallback('acp_theme', 'acp:ui:theme', isValidTheme);
  if (savedTheme) {
    document.body.setAttribute('data-acp-theme', savedTheme);
  }
  const savedFont = readPrefWithFallback('acp_font', 'acp:ui:font');
  if (savedFont) document.body.setAttribute('data-acp-font', savedFont);
  const savedSpacing = readPrefWithFallback('acp_spacing', 'acp:ui:spacing');
  if (savedSpacing) document.body.setAttribute('data-acp-spacing', savedSpacing);
  const savedSize = readPrefWithFallback('acp_font_size', 'acp:ui:font-size');
  if (savedSize) document.body.setAttribute('data-acp-font-size', savedSize);
})();

function readInitialSidebarWidth(): number {
  const raw = readPrefWithFallback(SIDEBAR_WIDTH_COOKIE, SIDEBAR_WIDTH_STORAGE_KEY, isValidSidebarWidth);
  if (raw) {
    return Number(raw);
  }
  return 260;
}

interface LastSessionMeta {
  id: string;
  cwd?: string;
  title?: string;
}

interface CachedSidebarSession {
  id: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

function readCachedSidebarSessions(): CachedSidebarSession[] {
  try {
    const raw = window.localStorage.getItem(CACHED_WORKSPACE_SESSIONS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: CachedSidebarSession[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<CachedSidebarSession>;
      if (typeof rec.id !== 'string' || !rec.id.trim() || rec.id.startsWith('draft:')) continue;
      const cwd = typeof rec.cwd === 'string' ? normalizeWorkspacePath(rec.cwd) : '';
      if (!cwd) continue;
      out.push({
        id: rec.id.trim(),
        cwd,
        ...(typeof rec.title === 'string' && rec.title.trim() ? { title: rec.title } : {}),
        ...(typeof rec.updatedAt === 'string' && rec.updatedAt ? { updatedAt: rec.updatedAt } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function writeCachedSidebarSessions(): void {
  try {
    const out: CachedSidebarSession[] = [];
    const qcCwd = quickChatStore.getState().cwd;
    const qcSegments = quickChatStore.getState().segments;
    const dispState = dispatcherStore.getState();
    for (const [wsCwd, ws] of acpStore.getState().workspaces) {
      if (
        ws.internal ||
        isQuickChatWorkspace(wsCwd, qcCwd) ||
        isDispatcherWorkspace(wsCwd, dispState.cwd)
      ) {
        continue;
      }
      for (const meta of ws.sessions.values()) {
        if (meta.agentId !== 'agy' || meta.id.startsWith('draft:')) continue;
        if (isQuickChatSessionId(meta.id, qcSegments)) continue;
        if (isDispatcherSessionId(meta.id, dispState.segments)) continue;
        if (findManagedTaskBySessionId(meta.id, dispState.tasks)) continue;
        const cwd = normalizeWorkspacePath(meta.cwd || wsCwd) || wsCwd;
        out.push({
          id: meta.id,
          cwd,
          ...(meta.title ? { title: meta.title } : {}),
          ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
        });
        if (out.length >= MAX_CACHED_WORKSPACE_SESSIONS) break;
      }
      if (out.length >= MAX_CACHED_WORKSPACE_SESSIONS) break;
    }
    if (out.length === 0) return;
    window.localStorage.setItem(CACHED_WORKSPACE_SESSIONS_KEY, JSON.stringify(out));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

function readLastSessionMeta(): LastSessionMeta | null {
  try {
    const raw = window.localStorage.getItem(LAST_SESSION_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastSessionMeta>;
    if (typeof parsed?.id === 'string' && parsed.id.trim()) {
      const normalizedCwd =
        typeof parsed.cwd === 'string' ? normalizeWorkspacePath(parsed.cwd) : '';
      return {
        id: parsed.id.trim(),
        cwd: normalizedCwd || undefined,
        ...(typeof parsed.title === 'string' && parsed.title.trim()
          ? { title: parsed.title }
          : {}),
      };
    }
  } catch {
    // Ignore storage / parse errors
  }
  return null;
}

function findSessionInfo(sessionId: string): { cwd: string; agentId?: string; title?: string } | undefined {
  for (const [wsCwd, ws] of acpStore.getState().workspaces) {
    const meta = ws.sessions.get(sessionId);
    if (meta) {
      const rawCwd = meta.cwd ?? wsCwd;
      return {
        cwd: normalizeWorkspacePath(rawCwd) || rawCwd,
        agentId: meta.agentId,
        ...(meta.title ? { title: meta.title } : {}),
      };
    }
  }
  return undefined;
}

function findSessionCwd(sessionId: string): string | undefined {
  return findSessionInfo(sessionId)?.cwd;
}

function isAgyOrUnknownSession(sessionId: string): boolean {
  const info = findSessionInfo(sessionId);
  return !info?.agentId || info.agentId === 'agy';
}

function ensureWorkspaceNormalized(rawCwd: string): string {
  const normalized = normalizeWorkspacePath(rawCwd) || rawCwd;
  const workspaces = acpStore.getState().workspaces;
  for (const key of workspaces.keys()) {
    if ((normalizeWorkspacePath(key) || key) === normalized) {
      return key;
    }
  }
  acpStore.getState().addWorkspace(normalized);
  return normalized;
}

function isMissingSessionError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? (err as { code?: unknown }).code
      : undefined;
  if (code === -32002 || code === -32602) return true;
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
          ? (err as { message: string }).message
          : '';
  return /not\s*found|no\s+such\s+session|does\s+not\s+exist|unknown\s+session|deleted|enoent|invalid\s+session/i.test(
    message,
  );
}

function clearStalePersistedSession(sessionId: string): void {
  if (getUiCookie(LAST_SESSION_COOKIE)?.trim() === sessionId) {
    deleteUiCookie(LAST_SESSION_COOKIE);
  }
  try {
    if (window.localStorage.getItem(LAST_SESSION_KEY)?.trim() === sessionId) {
      window.localStorage.removeItem(LAST_SESSION_KEY);
    }
    if (readLastSessionMeta()?.id === sessionId) {
      window.localStorage.removeItem(LAST_SESSION_META_KEY);
    }
  } catch {
    // Ignore storage errors
  }
  if (readSessionIdFromHash() === sessionId) {
    const activeSid = acpStore.getState().activeSessionId;
    const nextHash = activeSid && activeSid !== sessionId
      ? `#session=${encodeURIComponent(activeSid)}`
      : '';
    try {
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${window.location.search}${nextHash}`,
      );
    } catch {
      // Ignore history API errors
    }
  }
}

function readVisibleSplitPaneSessionIds(): string[] {
  const ids = new Set<string>(workbenchUiStore.getState().visiblePaneSessionIds);
  const activeSid = acpStore.getState().activeSessionId;
  if (activeSid) ids.add(activeSid);
  return Array.from(ids);
}

function isQuickChatHash(): boolean {
  return window.location.hash === '#quick-chat';
}

function readSessionIdFromHash(): string | null {
  const match = window.location.hash.match(/^#session=(.+)$/);
  if (!match) return null;
  try {
    const decoded = decodeURIComponent(match[1]).trim();
    return decoded || null;
  } catch {
    return null;
  }
}

function readInitialSessionId(): string | null {
  if (isQuickChatHash()) return null;
  const fromHash = readSessionIdFromHash();
  if (fromHash) return fromHash;
  if (initialPlatform?.quickChat) {
    // Entering agy-web without an explicit #session= link auto-opens Quick Chat.
    return null;
  }
  const fromCookie = getUiCookie(LAST_SESSION_COOKIE)?.trim();
  if (fromCookie) return fromCookie;
  try {
    const fromStorage = window.localStorage.getItem(LAST_SESSION_KEY)?.trim();
    if (fromStorage) return fromStorage;
  } catch {
    // Ignore storage errors
  }
  return readLastSessionMeta()?.id ?? null;
}

function persistQuickChatHash(): void {
  const nextHash = '#quick-chat';
  if (window.location.hash !== nextHash) {
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${window.location.search}${nextHash}`,
    );
  }
}

function persistSessionId(sessionId: string | null, cwd?: string): void {
  if (sessionId && isQuickChatSessionId(sessionId)) {
    persistQuickChatHash();
    return;
  }
  if (sessionId && (isDispatcherSessionId(sessionId) || findManagedTaskBySessionId(sessionId))) {
    // Keep Dispatcher and managed task sessions strictly isolated from
    // manual workspace persistence & last-session cache.
    return;
  }
  if (sessionId) {
    setUiCookie(LAST_SESSION_COOKIE, sessionId);
  } else {
    deleteUiCookie(LAST_SESSION_COOKIE);
  }
  try {
    if (sessionId) {
      window.localStorage.setItem(LAST_SESSION_KEY, sessionId);
      const prevMeta = readLastSessionMeta();
      const liveInfo = findSessionInfo(sessionId);
      const rawResolvedCwd =
        cwd ??
        liveInfo?.cwd ??
        (prevMeta?.id === sessionId ? prevMeta.cwd : undefined);
      const resolvedCwd = rawResolvedCwd ? normalizeWorkspacePath(rawResolvedCwd) || rawResolvedCwd : undefined;
      const resolvedTitle =
        liveInfo?.title ?? (prevMeta?.id === sessionId ? prevMeta.title : undefined);
      const meta: LastSessionMeta = {
        id: sessionId,
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        ...(resolvedTitle ? { title: resolvedTitle } : {}),
      };
      window.localStorage.setItem(LAST_SESSION_META_KEY, JSON.stringify(meta));
    } else {
      window.localStorage.removeItem(LAST_SESSION_KEY);
      window.localStorage.removeItem(LAST_SESSION_META_KEY);
    }
  } catch {
    // Ignore storage errors (private mode / quota)
  }
  const nextHash = sessionId ? `#session=${encodeURIComponent(sessionId)}` : '';
  if (window.location.hash !== nextHash) {
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${window.location.search}${nextHash}`,
    );
  }
}

const wsTarget = new URL('./ws', window.location.href);
wsTarget.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const LOCAL_AGENT_URL = wsTarget.toString();

const builtinAgents: AgentConfig[] = [{
  id: 'agy',
  name: 'Antigravity (agy)',
  protocol: 'v1',
  transport: { type: 'websocket', url: LOCAL_AGENT_URL },
}];

const PUBLIC_SHARE_MATCH = window.location.pathname.match(/\/share\/([A-Za-z0-9_-]{16,64})\/?$/);
const PUBLIC_SHARE_ID = PUBLIC_SHARE_MATCH ? PUBLIC_SHARE_MATCH[1] : null;

const initialPlatform = PUBLIC_SHARE_ID ? null : createWebPlatform({ enableFs: true });

// Synchronously hydrate cached workspaces, sidebar sessions, and the last
// active session before React's first paint so reloads never flash an empty
// workspace list or temporary New Session view while network RPCs complete.
const preRestoredSession: { id: string; cwd: string } | null = (() => {
  if (!initialPlatform) return null;
  try {
    const rawWs = initialPlatform.storage('workspaces').getItemSync?.('workspaces');
    if (rawWs) {
      const parsed = JSON.parse(rawWs) as unknown;
      if (Array.isArray(parsed)) {
        const paths = parsed
          .map((p) => (typeof p === 'string' ? normalizeWorkspacePath(p) : ''))
          .filter(Boolean);
        for (const p of paths) acpStore.getState().addWorkspace(p);
        if (paths.length > 1) acpStore.getState().reorderWorkspaces(paths);
      }
    }
  } catch {
    // Ignore corrupt workspace cache
  }

  const cachedQuickChat = readCachedQuickChatState();
  const hashSessionId = readSessionIdFromHash();

  for (const item of readCachedSidebarSessions()) {
    if (cachedQuickChat && isQuickChatWorkspace(item.cwd, cachedQuickChat.cwd)) continue;
    const wsKey = ensureWorkspaceNormalized(item.cwd);
    acpStore.getState().addSession({
      id: item.id,
      cwd: wsKey,
      agentId: 'agy',
      loaded: false,
      ...(item.title ? { title: item.title } : {}),
      ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
    });
  }

  // Auto-enter Quick Chat synchronously when opening agy-web without an
  // explicit non-quick-chat #session= link (or when explicitly on #quick-chat).
  const wantsQuickChat =
    Boolean(initialPlatform.quickChat) &&
    (!hashSessionId ||
      Boolean(cachedQuickChat && isQuickChatSessionId(hashSessionId, cachedQuickChat.segments)));

  if (wantsQuickChat && cachedQuickChat) {
    const targetId = prepareQuickChatSession(
      cachedQuickChat.cwd,
      cachedQuickChat.segments,
      'agy',
    );
    acpStore.getState().setActiveSession(targetId);
    if (targetId !== QUICK_CHAT_DRAFT_ID) {
      void hydrateSessionFromCache(targetId);
      void prefetchSessionRuntime(initialPlatform.sessionInspector, targetId);
    }
    return { id: targetId, cwd: cachedQuickChat.cwd };
  }

  const initialId = readInitialSessionId();
  if (!initialId) return null;
  const savedMeta = readLastSessionMeta();
  const cachedInfo = findSessionInfo(initialId);
  const rawCwd =
    cachedInfo?.cwd ?? (savedMeta?.id === initialId ? savedMeta.cwd : undefined);
  if (!rawCwd) return null;

  const wsKey = ensureWorkspaceNormalized(rawCwd);
  if (!cachedInfo) {
    acpStore.getState().addSession({
      id: initialId,
      cwd: wsKey,
      agentId: 'agy',
      loaded: false,
      ...(savedMeta?.id === initialId && savedMeta.title ? { title: savedMeta.title } : {}),
    });
  }
  acpStore.getState().setActiveSession(initialId);
  void hydrateSessionFromCache(initialId);
  void prefetchSessionRuntime(initialPlatform.sessionInspector, initialId);
  return { id: initialId, cwd: wsKey };
})();

function AppInner() {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const { hostSettings, quickChat: platformQuickChat } = usePlatform();
  const { getClient, reconnectAgent } = useAcpContext();
  const activeSessionId = useAcpStore((s) => s.activeSessionId);
  const agyStatus = useAcpStore((s) => s.agents.get('agy')?.status);
  const workspaceCount = useAcpStore((s) => s.workspaces.size);
  const quickChatHydrated = quickChatStore((s) => s.hydrated);
  const { sessions, selectSession } = useSessions();

  const [bootstrapStatus, setBootstrapStatus] = useState<HostAgyBootstrapStatus | null>(null);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);

  useEffect(() => {
    let active = true;
    hostSettings
      ?.loadBootstrapStatus?.()
      .then((st) => {
        if (active && st) setBootstrapStatus(st);
      })
      .catch(() => {
        // Non-fatal: older servers without /api/agy/bootstrap/status
      });
    return () => {
      active = false;
    };
  }, [hostSettings]);

  const showOnboarding = Boolean(
    bootstrapStatus &&
      (!bootstrapStatus.installed || !bootstrapStatus.authenticated) &&
      !onboardingDismissed,
  );

  const pendingRestoreIdRef = useRef<string | null>(
    preRestoredSession ? null : readInitialSessionId(),
  );
  const preRestoredRef = useRef<{ id: string; cwd: string } | null>(preRestoredSession);
  const initialExplicitHashRef = useRef<string | null>(readSessionIdFromHash());
  const quickChatAutoEnteredRef = useRef(false);
  const allowReplaceActiveRef = useRef(false);
  const [restoreSeq, setRestoreSeq] = useState(0);
  const directRestoreAttemptedRef = useRef<string | null>(null);
  const directRestoreInFlightRef = useRef(false);
  const unmountedRef = useRef(false);
  const prevActiveSessionIdRef = useRef<string | null>(null);
  const [connBanner, setConnBanner] = useState<'hidden' | 'reconnecting' | 'reconnected'>('hidden');
  const wasDisconnectedRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectingInFlightRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  // Cache initial sidebar width once instead of reading cookies on every render,
  // and debounce sidebar width persistence while dragging the resize handle,
  // flushing any pending write on unmount or beforeunload.
  const initialSidebarWidth = useMemo(() => readInitialSidebarWidth(), []);
  const sidebarWidthTimerRef = useRef<number | null>(null);
  const pendingSidebarWidthRef = useRef<string | null>(null);

  const flushPendingSidebarWidth = useCallback(() => {
    if (sidebarWidthTimerRef.current !== null) {
      window.clearTimeout(sidebarWidthTimerRef.current);
      sidebarWidthTimerRef.current = null;
    }
    if (pendingSidebarWidthRef.current !== null) {
      const value = pendingSidebarWidthRef.current;
      pendingSidebarWidthRef.current = null;
      writePrefWithFallback(SIDEBAR_WIDTH_COOKIE, SIDEBAR_WIDTH_STORAGE_KEY, value);
    }
  }, []);

  const handleSidebarWidthChange = useCallback(
    (w: number) => {
      const rounded = String(Math.round(w));
      pendingSidebarWidthRef.current = rounded;
      if (sidebarWidthTimerRef.current !== null) {
        window.clearTimeout(sidebarWidthTimerRef.current);
      }
      sidebarWidthTimerRef.current = window.setTimeout(() => {
        flushPendingSidebarWidth();
      }, 200);
    },
    [flushPendingSidebarWidth],
  );

  useEffect(() => {
    return () => {
      flushPendingSidebarWidth();
    };
  }, [flushPendingSidebarWidth]);

  // Flush debounced sidebar width and guard against accidental reload/close
  // when FileViewer has unsaved edits.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      flushPendingSidebarWidth();
      if (fileViewerStore.getState().hasAnyDirtyContents()) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [flushPendingSidebarWidth]);

  // Eagerly hydrate the last active session from IndexedDB + prefetch host
  // runtime on initial mount so messages, subagents, and tasks are ready
  // before the WebSocket finishes connecting.
  useEffect(() => {
    const initialId = pendingRestoreIdRef.current ?? preRestoredRef.current?.id ?? null;
    if (initialId && initialId !== QUICK_CHAT_DRAFT_ID && initialPlatform) {
      void hydrateSessionFromCache(initialId);
      void prefetchSessionRuntime(initialPlatform.sessionInspector, initialId);
    }
  }, []);

  // Sync a synchronously pre-restored active session as soon as the WebSocket
  // connects (zero artificial delay, without waiting for all workspace lists).
  useEffect(() => {
    if (agyStatus !== 'connected') return;
    const target = preRestoredRef.current;
    if (!target) return;
    preRestoredRef.current = null;
    if (target.id === QUICK_CHAT_DRAFT_ID) return;
    if (acpStore.getState().activeSessionId !== target.id) return;
    const client = getClient('agy');
    if (!client) return;

    void hydrateSessionFromCache(target.id)
      .then(() => syncOrLoadSession(client, target.id, target.cwd))
      .then(() => {
        if (unmountedRef.current) return;
        acpStore.getState().updateSession(target.id, { loaded: true });
      })
      .catch((err) => {
        if (!isMissingSessionError(err)) return;
        if (isQuickChatSessionId(target.id)) {
          ensureQuickChatDraft(target.cwd, 'agy');
          acpStore.getState().setActiveSession(QUICK_CHAT_DRAFT_ID);
          return;
        }
        clearStalePersistedSession(target.id);
        acpStore.getState().removeSession(target.id);
        sessionStore.getState().removeSession(target.id);
      });
  }, [agyStatus, getClient]);

  // Hydrate Quick Chat from server on startup and auto-enter Quick Chat when
  // opening agy-web without an explicit non-quick-chat #session= deep link.
  useEffect(() => {
    if (!platformQuickChat) return;
    let active = true;
    void quickChatStore
      .getState()
      .hydrateFromServer(platformQuickChat)
      .then((qcState) => {
        if (!active || unmountedRef.current || !qcState) return;
        const explicitHash = initialExplicitHashRef.current;
        const hashPointsToQuickChat = Boolean(
          explicitHash && isQuickChatSessionId(explicitHash, qcState.segments),
        );
        if (explicitHash && !hashPointsToQuickChat) return;

        const curActive = acpStore.getState().activeSessionId;
        const curIsQuickChat = isQuickChatSessionId(curActive, qcState.segments);
        if (curActive && !curIsQuickChat) return;
        if (quickChatAutoEnteredRef.current && curIsQuickChat) return;
        quickChatAutoEnteredRef.current = true;

        const targetId = prepareQuickChatSession(qcState.cwd, qcState.segments, 'agy');
        const alreadyPreRestored =
          curActive === targetId &&
          (preRestoredSession?.id === targetId || preRestoredRef.current?.id === targetId);
        pendingRestoreIdRef.current = null;
        allowReplaceActiveRef.current = false;
        if (curActive !== targetId) {
          acpStore.getState().setActiveSession(targetId);
        }

        if (targetId === QUICK_CHAT_DRAFT_ID || alreadyPreRestored) return;
        void hydrateSessionFromCache(targetId);
        void prefetchSessionRuntime(initialPlatform?.sessionInspector, targetId);
        const client = getClient('agy');
        if (client && acpStore.getState().agents.get('agy')?.status === 'connected') {
          void syncOrLoadSession(client, targetId, qcState.cwd)
            .then(() => {
              if (!unmountedRef.current) {
                acpStore.getState().updateSession(targetId, { loaded: true });
              }
            })
            .catch((err) => {
              if (isMissingSessionError(err)) {
                ensureQuickChatDraft(qcState.cwd, 'agy');
                acpStore.getState().setActiveSession(QUICK_CHAT_DRAFT_ID);
              }
            });
        } else {
          preRestoredRef.current = { id: targetId, cwd: qcState.cwd };
        }
      });
    return () => {
      active = false;
    };
  }, [platformQuickChat, getClient]);

  // Persist a lightweight sidebar session-list cache in localStorage once live
  // sessions arrive so future reloads render workspaces + sessions immediately.
  useEffect(() => {
    if (agyStatus !== 'connected') return;
    let timer: number | null = null;
    const scheduleSave = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        writeCachedSidebarSessions();
      }, 450);
    };
    scheduleSave();
    const unsub = acpStore.subscribe(scheduleSave);
    return () => {
      unsub();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [agyStatus]);

  // Stop attempting startup auto-restore if the saved session never connects
  // within 15s (unless a direct page-2+ restore or manual hash nav is active).
  useEffect(() => {
    if (!pendingRestoreIdRef.current) return;
    const timer = window.setTimeout(() => {
      if (!directRestoreInFlightRef.current && !allowReplaceActiveRef.current) {
        pendingRestoreIdRef.current = null;
      }
    }, 15000);
    return () => window.clearTimeout(timer);
  }, []);

  // Auto-restore the last active session once page-1 workspace sessions hydrate.
  useEffect(() => {
    const targetId = pendingRestoreIdRef.current;
    if (!targetId) return;
    if (directRestoreInFlightRef.current) return;
    if (activeSessionId && !allowReplaceActiveRef.current) {
      pendingRestoreIdRef.current = null;
      return;
    }
    if (sessions.some((s) => s.id === targetId)) {
      pendingRestoreIdRef.current = null;
      allowReplaceActiveRef.current = false;
      void selectSession(targetId);
    }
  }, [sessions, activeSessionId, selectSession, restoreSeq]);

  // Direct restore fallback for page-2+ sessions that are not returned in page-1
  // `session/list` once the agent connects (including manual `#session=<id>` nav).
  useEffect(() => {
    if (agyStatus !== 'connected') return;
    // Wait for Quick Chat state hydration before direct-restoring a `#session=` hash
    // so a Quick Chat segment link never races into a normal user workspace.
    if (platformQuickChat && !quickChatHydrated) return;
    const targetId = pendingRestoreIdRef.current;
    const allowReplace = allowReplaceActiveRef.current;
    if (!targetId || (!allowReplace && activeSessionId)) return;
    if (sessions.some((s) => s.id === targetId)) return;
    if (directRestoreAttemptedRef.current === targetId) return;

    const delayMs = allowReplace ? 0 : 600;
    const timer = window.setTimeout(() => {
      if (unmountedRef.current) return;
      const currentTarget = pendingRestoreIdRef.current;
      const allowReplaceNow = allowReplaceActiveRef.current;
      const activeBeforeRestore = acpStore.getState().activeSessionId;
      if (!currentTarget || (!allowReplaceNow && activeBeforeRestore)) return;
      if (isQuickChatSessionId(currentTarget)) {
        const qc = quickChatStore.getState();
        if (qc.cwd) {
          const targetQcId = prepareQuickChatSession(qc.cwd, qc.segments, 'agy');
          pendingRestoreIdRef.current = null;
          allowReplaceActiveRef.current = false;
          acpStore.getState().setActiveSession(targetQcId);
        }
        return;
      }
      if (findSessionCwd(currentTarget)) {
        pendingRestoreIdRef.current = null;
        allowReplaceActiveRef.current = false;
        void selectSession(currentTarget);
        return;
      }
      if (directRestoreAttemptedRef.current === currentTarget) return;

      const client = getClient('agy');
      if (!client) return;

      const savedMeta = readLastSessionMeta();
      const firstVisibleWorkspace = Array.from(acpStore.getState().workspaces.values()).find(
        (ws) => !ws.internal,
      )?.cwd;
      const activeCwdBefore = activeBeforeRestore ? findSessionCwd(activeBeforeRestore) : undefined;
      const visibleActiveCwd =
        activeCwdBefore && !acpStore.getState().workspaces.get(activeCwdBefore)?.internal
          ? activeCwdBefore
          : undefined;
      const rawSavedCwd =
        (savedMeta?.id === currentTarget ? savedMeta.cwd : undefined) ??
        visibleActiveCwd ??
        firstVisibleWorkspace;
      const savedCwd = rawSavedCwd ? normalizeWorkspacePath(rawSavedCwd) || rawSavedCwd : undefined;
      if (!savedCwd) return;

      directRestoreAttemptedRef.current = currentTarget;
      directRestoreInFlightRef.current = true;
      void hydrateSessionFromCache(currentTarget)
        .then(() => syncOrLoadSession(client, currentTarget, savedCwd))
        .then(() => {
          if (unmountedRef.current) return;
          if (pendingRestoreIdRef.current !== currentTarget) return;
          const currentActive = acpStore.getState().activeSessionId;
          if (!allowReplaceNow ? currentActive : currentActive !== activeBeforeRestore) {
            return;
          }
          const resolvedCwd = ensureWorkspaceNormalized(savedCwd);
          if (!findSessionCwd(currentTarget)) {
            acpStore.getState().addSession({
              id: currentTarget,
              cwd: resolvedCwd,
              agentId: 'agy',
              loaded: true,
            });
          } else {
            acpStore.getState().updateSession(currentTarget, { loaded: true });
          }
          pendingRestoreIdRef.current = null;
          allowReplaceActiveRef.current = false;
          acpStore.getState().setActiveSession(currentTarget);
        })
        .catch((err) => {
          // Session no longer exists on disk or failed to load; stop retrying
          if (pendingRestoreIdRef.current === currentTarget) {
            pendingRestoreIdRef.current = null;
            allowReplaceActiveRef.current = false;
          }
          const ghost = sessionStore.getState().sessions.get(currentTarget);
          if (
            ghost &&
            !findSessionCwd(currentTarget) &&
            ghost.messages.length === 0 &&
            ghost.queuedMessages.length === 0
          ) {
            sessionStore.getState().removeSession(currentTarget);
          }
          if (isMissingSessionError(err)) {
            clearStalePersistedSession(currentTarget);
          }
        })
        .finally(() => {
          directRestoreInFlightRef.current = false;
        });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [agyStatus, activeSessionId, sessions, workspaceCount, restoreSeq, platformQuickChat, quickChatHydrated, getClient, selectSession]);

  // Persist active session ID + cwd to localStorage + cookie + URL hash; clear if
  // user explicitly closes or leaves the active session.
  useEffect(() => {
    if (activeSessionId) {
      persistSessionId(activeSessionId, findSessionCwd(activeSessionId));
    } else if (prevActiveSessionIdRef.current !== null) {
      persistSessionId(null);
    }
    prevActiveSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  // Sync manual URL hash navigation (#session=<id> and #quick-chat).
  useEffect(() => {
    const onHashChange = () => {
      if (isQuickChatHash()) {
        const qc = quickChatStore.getState();
        if (!qc.cwd) return;
        const targetId = prepareQuickChatSession(qc.cwd, qc.segments, 'agy');
        pendingRestoreIdRef.current = null;
        allowReplaceActiveRef.current = false;
        if (targetId === QUICK_CHAT_DRAFT_ID) {
          acpStore.getState().setActiveSession(QUICK_CHAT_DRAFT_ID);
        } else {
          void selectSession(targetId);
        }
        return;
      }
      const targetId = readSessionIdFromHash();
      if (!targetId || targetId === activeSessionId) return;
      if (sessions.some((s) => s.id === targetId)) {
        pendingRestoreIdRef.current = null;
        allowReplaceActiveRef.current = false;
        void selectSession(targetId);
      } else {
        directRestoreAttemptedRef.current = null;
        pendingRestoreIdRef.current = targetId;
        allowReplaceActiveRef.current = true;
        setRestoreSeq((n) => n + 1);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [activeSessionId, sessions, selectSession]);

  const handleActiveViewChange = useCallback(
    (view: SidebarViewId) => {
      if (view === SIDEBAR_VIEW_NEW_SESSION) {
        pendingRestoreIdRef.current = null;
        allowReplaceActiveRef.current = false;
        persistSessionId(null);
      } else if (view === SIDEBAR_VIEW_SESSIONS && activeSessionId) {
        persistSessionId(activeSessionId, findSessionCwd(activeSessionId));
      }
    },
    [activeSessionId],
  );

  // Graceful in-place WebSocket reconnection without losing unsent drafts, open
  // FileViewer edits, split panes, or live terminal tabs.
  const attemptInPlaceReconnect = useCallback(async () => {
    if (!reconnectAgent || reconnectingInFlightRef.current) return false;
    reconnectingInFlightRef.current = true;
    try {
      const healthSignal =
        typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(5000)
          : undefined;
      const resp = await fetch('./api/health', {
        cache: 'no-store',
        ...(healthSignal ? { signal: healthSignal } : {}),
      });
      if (!resp.ok) return false;
      const data = (await resp.json()) as { ok?: boolean; agentReachable?: boolean };
      if (!data.ok || data.agentReachable === false) return false;

      // Capture all visible split pane session IDs (plus activeSessionId) AND
      // any background 'agy' sessions with queued messages before reconnecting
      // so page-2+ panes and background queued sessions survive page-1 refresh
      // and get reloaded/flushed.
      const visibleSessionIds = readVisibleSplitPaneSessionIds().filter(isAgyOrUnknownSession);
      const queuedSessionIds: string[] = [];
      for (const [sid, sData] of sessionStore.getState().sessions) {
        if (sData.queuedMessages.length > 0 && isAgyOrUnknownSession(sid)) {
          queuedSessionIds.push(sid);
        }
      }
      const candidateSessionIds = new Set<string>([...visibleSessionIds, ...queuedSessionIds]);
      const cwdBySessionId = new Map<string, string>();
      for (const sid of candidateSessionIds) {
        const cwd = findSessionCwd(sid);
        if (cwd) cwdBySessionId.set(sid, cwd);
      }
      const preserveSessionIds = new Set<string>(candidateSessionIds);

      const reconnectWithOptions = reconnectAgent as (
        agentId: string,
        options?: { preserveSessionIds?: ReadonlySet<string> },
      ) => Promise<void>;
      await reconnectWithOptions('agy', { preserveSessionIds });

      // Re-sync ALL visible split pane sessions and background queued sessions
      // owned by 'agy' (hits PersistentAcpBridge replay cache if mid-turn,
      // re-registers socket subscriptions, flushes pending permissions, and
      // flushes queued prompts once idle).
      const client = getClient('agy');
      if (client) {
        const toReload = new Set<string>(candidateSessionIds);
        const currentSid = acpStore.getState().activeSessionId;
        if (currentSid && isAgyOrUnknownSession(currentSid)) {
          toReload.add(currentSid);
        }
        for (const [sid, sData] of sessionStore.getState().sessions) {
          if (sData.queuedMessages.length > 0 && isAgyOrUnknownSession(sid)) {
            toReload.add(sid);
          }
        }

        await Promise.allSettled(
          Array.from(toReload).map(async (sid) => {
            if (!isAgyOrUnknownSession(sid)) return;
            // Skip if SessionPanes already finished reloading this session on
            // the freshly connected client.
            const existingCwd = findSessionCwd(sid);
            if (existingCwd && acpStore.getState().workspaces.get(existingCwd)?.sessions.get(sid)?.loaded) {
              return;
            }
            const rawCwd = existingCwd ?? cwdBySessionId.get(sid);
            if (!rawCwd) return;
            const cwd = normalizeWorkspacePath(rawCwd) || rawCwd;
            await hydrateSessionFromCache(sid);
            await syncOrLoadSession(client, sid, cwd);
            if (!findSessionCwd(sid)) {
              const resolvedCwd = ensureWorkspaceNormalized(cwd);
              acpStore.getState().addSession({
                id: sid,
                cwd: resolvedCwd,
                agentId: 'agy',
                loaded: true,
              });
            } else {
              acpStore.getState().updateSession(sid, { loaded: true });
            }
          }),
        );
      }
      reconnectAttemptRef.current = 0;
      return true;
    } catch {
      return false;
    } finally {
      reconnectingInFlightRef.current = false;
    }
  }, [reconnectAgent, getClient]);

  // Auto-hide the transient "reconnected" toast banner after 2.2s.
  useEffect(() => {
    if (connBanner !== 'reconnected') return;
    const hideTimer = window.setTimeout(() => setConnBanner('hidden'), 2200);
    return () => window.clearTimeout(hideTimer);
  }, [connBanner]);

  useEffect(() => {
    const lost = agyStatus === 'disconnected' || agyStatus === 'error';
    if (!lost) {
      if (agyStatus === 'connected' && wasDisconnectedRef.current) {
        wasDisconnectedRef.current = false;
        setConnBanner('reconnected');
      }
      return;
    }

    wasDisconnectedRef.current = true;
    setConnBanner('reconnecting');
    let cancelled = false;
    let timerId: number | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const attempt = reconnectAttemptRef.current;
      const delay = Math.min(15_000, 1000 * Math.pow(1.6, Math.min(attempt, 5)));
      timerId = window.setTimeout(async () => {
        if (cancelled) return;
        reconnectAttemptRef.current += 1;
        const ok = await attemptInPlaceReconnect();
        if (!ok && !cancelled) {
          scheduleNext();
        }
      }, delay);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [agyStatus, attemptInPlaceReconnect]);

  // Catch up visible sessions and probe for half-open WebSockets whenever the
  // user returns to this tab from the background or regains network connectivity.
  const resumeSyncInFlightRef = useRef(false);
  const lastResumeSyncAtRef = useRef(0);

  const syncVisibleOnResume = useCallback(async () => {
    if (showOnboarding || resumeSyncInFlightRef.current || reconnectingInFlightRef.current) return;
    const now = Date.now();
    if (now - lastResumeSyncAtRef.current < 1200) return;

    const currentStatus = acpStore.getState().agents.get('agy')?.status;
    if (currentStatus === 'disconnected' || currentStatus === 'error') {
      reconnectAttemptRef.current = 0;
      await attemptInPlaceReconnect();
      return;
    }
    if (currentStatus !== 'connected') return;

    const client = getClient('agy');
    if (!client) return;

    const visibleIds = readVisibleSplitPaneSessionIds().filter(isAgyOrUnknownSession);
    if (visibleIds.length === 0) return;

    resumeSyncInFlightRef.current = true;
    try {
      let socketUnresponsive = false;
      await Promise.all(
        visibleIds.map(async (sid) => {
          const cwd = findSessionCwd(sid);
          if (!cwd) return;
          const sess = sessionStore.getState().sessions.get(sid);
          if (sess?.isLoadingHistory || sess?.isSyncing) return;
          if (!sess || sess.messages.length === 0 || !sess.syncCursor) {
            if (acpStore.getState().workspaces.get(cwd)?.sessions.get(sid)?.loaded) return;
          }
          let timeoutId: number | null = null;
          try {
            await Promise.race([
              syncOrLoadSession(client, sid, cwd),
              new Promise<never>((_, reject) => {
                timeoutId = window.setTimeout(
                  () => reject(new Error('Resume sync timed out')),
                  6000,
                );
              }),
            ]);
          } catch {
            socketUnresponsive = true;
          } finally {
            if (timeoutId !== null) window.clearTimeout(timeoutId);
          }
        }),
      );
      lastResumeSyncAtRef.current = Date.now();
      if (socketUnresponsive) {
        reconnectAttemptRef.current = 0;
        await attemptInPlaceReconnect();
      }
    } finally {
      resumeSyncInFlightRef.current = false;
    }
  }, [showOnboarding, attemptInPlaceReconnect, getClient]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void syncVisibleOnResume();
      }
    };
    const onOnline = () => {
      void syncVisibleOnResume();
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) void syncVisibleOnResume();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [syncVisibleOnResume]);

  return (
    <>
      {connBanner !== 'hidden' && !showOnboarding && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            top: 12,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '8px 14px',
            borderRadius: 8,
            background:
              connBanner === 'reconnected'
                ? 'rgba(22, 48, 34, 0.95)'
                : 'rgba(24, 24, 28, 0.95)',
            border:
              connBanner === 'reconnected'
                ? '1px solid rgba(82, 196, 26, 0.55)'
                : '1px solid rgba(250, 173, 20, 0.5)',
            color: '#f5f5f5',
            fontSize: 13,
            boxShadow: '0 6px 20px rgba(0, 0, 0, 0.45)',
          }}
        >
          <span>
            {connBanner === 'reconnected'
              ? isZh
                ? 'AGY Web 已重新连接'
                : 'Reconnected to AGY Web'
              : isZh
                ? 'AGY Web 连接已断开，正在自动无损重连…'
                : 'AGY Web disconnected. Reconnecting…'}
          </span>
          {connBanner === 'reconnecting' && (
            <>
              <button
                type="button"
                onClick={() => void attemptInPlaceReconnect()}
                style={{
                  padding: '2px 8px',
                  borderRadius: 5,
                  border: '1px solid rgba(255, 255, 255, 0.28)',
                  background: 'rgba(255, 255, 255, 0.12)',
                  color: '#fff',
                  cursor: 'pointer',
                  fontSize: 12,
                }}
              >
                {isZh ? '立即重试' : 'Retry'}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  padding: '2px 8px',
                  borderRadius: 5,
                  border: '1px solid rgba(255, 255, 255, 0.18)',
                  background: 'transparent',
                  color: 'rgba(255,255,255,0.8)',
                  cursor: 'pointer',
                  fontSize: 12,
                }}
              >
                {isZh ? '刷新页面' : 'Reload'}
              </button>
            </>
          )}
        </div>
      )}
      <WorkbenchShell
        sessionId={activeSessionId}
        onActiveViewChange={handleActiveViewChange}
        sidebarWidth={initialSidebarWidth}
        onSidebarWidthChange={handleSidebarWidthChange}
      />
      <LoginDialog />
      {showOnboarding && bootstrapStatus && (
        <AgyOnboardingOverlay
          status={bootstrapStatus}
          onStatusChange={setBootstrapStatus}
          onComplete={() => {
            setOnboardingDismissed(true);
            void attemptInPlaceReconnect();
          }}
          onDismiss={() => setOnboardingDismissed(true)}
        />
      )}
    </>
  );
}

function App({ platform }: { platform: Platform }) {
  const initialTheme = useMemo<'dark' | 'light'>(() => {
    const saved = readPrefWithFallback('acp_theme', 'acp:ui:theme', isValidTheme);
    return saved === 'light' || saved === 'dark' ? saved : 'dark';
  }, []);
  return (
    <AcpApp
      platform={platform}
      agents={builtinAgents}
      theme={initialTheme}
    >
      <AppInner />
    </AcpApp>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  PUBLIC_SHARE_ID ? <ShareViewer shareId={PUBLIC_SHARE_ID} /> : <App platform={initialPlatform!} />,
);
