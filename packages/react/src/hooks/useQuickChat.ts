import { create } from 'zustand';
import {
  acpStore,
  canonicalFsPath,
  findWorkspaceBySession,
  isSameFsPath,
  sessionStore,
} from '@acp-components/core';
import type { SessionId } from '@acp-components/core';
import type {
  HostQuickChatSegment,
  HostQuickChatState,
  PlatformQuickChat,
} from '../context/PlatformContext';
import { setDraftConfigOverride } from '../utils/draftSessions';
import { showToast } from './useToast';

export const QUICK_CHAT_DRAFT_ID: SessionId = 'draft:quick-chat';
const QUICK_CHAT_CACHE_KEY = 'acp:quick-chat';

function sanitizeQuickChatState(raw: unknown): HostQuickChatState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Partial<HostQuickChatState>;
  const cwd = typeof obj.cwd === 'string' ? canonicalFsPath(obj.cwd) : '';
  if (!cwd) return null;
  const indexFilePath =
    typeof obj.indexFilePath === 'string' && obj.indexFilePath.trim()
      ? obj.indexFilePath.trim()
      : undefined;
  const segments: HostQuickChatSegment[] = [];
  const seen = new Set<string>();
  if (Array.isArray(obj.segments)) {
    for (const item of obj.segments) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<HostQuickChatSegment>;
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
      if (!sessionId || sessionId.startsWith('draft:') || seen.has(sessionId)) continue;
      seen.add(sessionId);
      const createdAt =
        typeof rec.createdAt === 'string' && rec.createdAt.trim()
          ? rec.createdAt.trim()
          : new Date().toISOString();
      const clearedAt =
        typeof rec.clearedAt === 'string' && rec.clearedAt.trim()
          ? rec.clearedAt.trim()
          : undefined;
      const summary =
        typeof rec.summary === 'string' && rec.summary.trim()
          ? rec.summary.trim()
          : undefined;
      const turnCount =
        typeof rec.turnCount === 'number' && Number.isInteger(rec.turnCount) && rec.turnCount > 0
          ? rec.turnCount
          : undefined;
      segments.push({
        sessionId,
        createdAt,
        ...(clearedAt ? { clearedAt } : {}),
        ...(summary ? { summary } : {}),
        ...(turnCount !== undefined ? { turnCount } : {}),
      });
    }
  }
  return {
    version: 1,
    cwd,
    ...(indexFilePath ? { indexFilePath } : {}),
    segments,
  };
}

export function readCachedQuickChatState(): HostQuickChatState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(QUICK_CHAT_CACHE_KEY);
    if (!raw) return null;
    return sanitizeQuickChatState(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeCachedQuickChatState(state: HostQuickChatState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(QUICK_CHAT_CACHE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export interface QuickChatStoreState {
  cwd: string | null;
  indexFilePath: string | null;
  segments: HostQuickChatSegment[];
  hydrated: boolean;
  loading: boolean;
  clearing: boolean;
  setStateFromHost: (state: HostQuickChatState) => void;
  hydrateFromServer: (adapter?: PlatformQuickChat) => Promise<HostQuickChatState | null>;
  appendSegment: (
    sessionId: string,
    adapter?: PlatformQuickChat,
  ) => Promise<HostQuickChatState | null>;
  clearContext: (adapter?: PlatformQuickChat) => Promise<HostQuickChatState | null>;
  __resetForTests: () => void;
}

const initialCached = readCachedQuickChatState();
let inFlightHydrate: Promise<HostQuickChatState | null> | null = null;
let mutationSeq = 0;

export const quickChatStore = create<QuickChatStoreState>((set, get) => ({
  cwd: initialCached?.cwd ?? null,
  indexFilePath: initialCached?.indexFilePath ?? null,
  segments: initialCached?.segments ?? [],
  hydrated: false,
  loading: false,
  clearing: false,

  setStateFromHost: (raw) => {
    const clean = sanitizeQuickChatState(raw);
    if (!clean) return;
    mutationSeq += 1;
    writeCachedQuickChatState(clean);
    set({
      cwd: clean.cwd,
      indexFilePath: clean.indexFilePath ?? get().indexFilePath,
      segments: clean.segments,
      hydrated: true,
      loading: false,
    });
  },

  hydrateFromServer: async (adapter) => {
    if (!adapter) {
      set({ hydrated: true, loading: false });
      return null;
    }
    if (inFlightHydrate) return inFlightHydrate;
    const startSeq = mutationSeq;
    set({ loading: true });
    inFlightHydrate = adapter
      .load()
      .then((res) => {
        const clean = sanitizeQuickChatState(res);
        // Drop stale load snapshots if a local mutation (append/clear) happened in flight.
        if (mutationSeq !== startSeq) {
          set({ hydrated: true, loading: false });
          const cur = get();
          return cur.cwd
            ? {
                version: 1 as const,
                cwd: cur.cwd,
                ...(cur.indexFilePath ? { indexFilePath: cur.indexFilePath } : {}),
                segments: cur.segments,
              }
            : clean;
        }
        if (clean) {
          writeCachedQuickChatState(clean);
          set({
            cwd: clean.cwd,
            indexFilePath: clean.indexFilePath ?? get().indexFilePath,
            segments: clean.segments,
            hydrated: true,
            loading: false,
          });
          return clean;
        }
        set({ hydrated: true, loading: false });
        return null;
      })
      .catch((err) => {
        console.warn('[quick-chat] failed to load state:', err);
        set({ hydrated: true, loading: false });
        return null;
      })
      .finally(() => {
        inFlightHydrate = null;
      });
    return inFlightHydrate;
  },

  appendSegment: async (sessionId, adapter) => {
    const trimmed = sessionId.trim();
    if (!trimmed || trimmed.startsWith('draft:')) return null;
    mutationSeq += 1;
    const prev = get();
    const prevSegments = prev.segments;
    const nowIso = new Date().toISOString();
    const hadOptimistic = Boolean(prev.cwd && !prevSegments.some((s) => s.sessionId === trimmed));
    if (hadOptimistic && prev.cwd) {
      const optimisticSegments = prevSegments.map((seg, idx) =>
        idx === prevSegments.length - 1 && !seg.clearedAt ? { ...seg, clearedAt: nowIso } : seg,
      );
      optimisticSegments.push({ sessionId: trimmed, createdAt: nowIso });
      const optimistic: HostQuickChatState = {
        version: 1,
        cwd: prev.cwd,
        ...(prev.indexFilePath ? { indexFilePath: prev.indexFilePath } : {}),
        segments: optimisticSegments,
      };
      writeCachedQuickChatState(optimistic);
      set({ segments: optimisticSegments });
    }
    if (!adapter) {
      const cur = get();
      return cur.cwd
        ? {
            version: 1,
            cwd: cur.cwd,
            ...(cur.indexFilePath ? { indexFilePath: cur.indexFilePath } : {}),
            segments: cur.segments,
          }
        : null;
    }
    try {
      const res = await adapter.appendSegment(trimmed);
      const clean = sanitizeQuickChatState(res);
      if (clean) {
        writeCachedQuickChatState(clean);
        set({
          cwd: clean.cwd,
          indexFilePath: clean.indexFilePath ?? get().indexFilePath,
          segments: clean.segments,
          hydrated: true,
        });
        return clean;
      }
      throw new Error('Invalid quick-chat response from server');
    } catch (err) {
      if (hadOptimistic && prev.cwd) {
        mutationSeq += 1;
        writeCachedQuickChatState({
          version: 1,
          cwd: prev.cwd,
          ...(prev.indexFilePath ? { indexFilePath: prev.indexFilePath } : {}),
          segments: prevSegments,
        });
        set({ segments: prevSegments });
      }
      throw err;
    }
  },

  clearContext: async (adapter) => {
    if (get().clearing) return null;
    mutationSeq += 1;
    set({ clearing: true });
    try {
      if (adapter) {
        const res = await adapter.clear();
        const clean = sanitizeQuickChatState(res);
        if (clean) {
          writeCachedQuickChatState(clean);
          set({
            cwd: clean.cwd,
            indexFilePath: clean.indexFilePath ?? get().indexFilePath,
            segments: clean.segments,
            hydrated: true,
          });
          return clean;
        }
        return null;
      }
      const cur = get();
      if (!cur.cwd || cur.segments.length === 0) return null;
      const last = cur.segments[cur.segments.length - 1];
      if (last.clearedAt) {
        return {
          version: 1,
          cwd: cur.cwd,
          ...(cur.indexFilePath ? { indexFilePath: cur.indexFilePath } : {}),
          segments: cur.segments,
        };
      }
      const nowIso = new Date().toISOString();
      const nextSegments = cur.segments.map((seg, idx) =>
        idx === cur.segments.length - 1 ? { ...seg, clearedAt: nowIso } : seg,
      );
      const nextState: HostQuickChatState = {
        version: 1,
        cwd: cur.cwd,
        ...(cur.indexFilePath ? { indexFilePath: cur.indexFilePath } : {}),
        segments: nextSegments,
      };
      writeCachedQuickChatState(nextState);
      set({ segments: nextSegments });
      return nextState;
    } finally {
      set({ clearing: false });
    }
  },

  __resetForTests: () => {
    inFlightHydrate = null;
    mutationSeq = 0;
    set({
      cwd: null,
      indexFilePath: null,
      segments: [],
      hydrated: false,
      loading: false,
      clearing: false,
    });
  },
}));

export function isQuickChatSessionId(
  sessionId: string | null | undefined,
  segments: readonly HostQuickChatSegment[] = quickChatStore.getState().segments,
): boolean {
  if (!sessionId) return false;
  if (sessionId === QUICK_CHAT_DRAFT_ID) return true;
  return segments.some((s) => s.sessionId === sessionId);
}

export function isQuickChatWorkspace(
  cwd: string | null | undefined,
  quickChatCwd: string | null | undefined = quickChatStore.getState().cwd,
): boolean {
  if (!cwd || !quickChatCwd) return false;
  return isSameFsPath(cwd, quickChatCwd);
}

export function getQuickChatActiveSegment(
  segments: readonly HostQuickChatSegment[] = quickChatStore.getState().segments,
): HostQuickChatSegment | null {
  if (segments.length === 0) return null;
  const last = segments[segments.length - 1];
  return last && !last.clearedAt ? last : null;
}

export function getQuickChatPrecedingSegments(
  sessionId: string | null | undefined,
  segments: readonly HostQuickChatSegment[] = quickChatStore.getState().segments,
): HostQuickChatSegment[] {
  if (!sessionId || segments.length === 0) return [];
  if (sessionId === QUICK_CHAT_DRAFT_ID) return [...segments];
  const idx = segments.findIndex((s) => s.sessionId === sessionId);
  if (idx <= 0) return [];
  return segments.slice(0, idx);
}

export function resolveQuickChatAgentId(): string | null {
  const agents = acpStore.getState().agents;
  const agy = agents.get('agy');
  if (agy) return agy.id;
  for (const agent of agents.values()) {
    if (agent.status === 'connected') return agent.id;
  }
  const first = agents.values().next().value;
  return first?.id ?? null;
}

/**
 * Ensure `draft:quick-chat` exists under the fixed internal Quick Chat workspace
 * and inherits config options (model, effort, permissions) from the previous
 * segment when available.
 */
export function ensureQuickChatDraft(
  cwd: string,
  agentId: string,
  inheritFromSessionId?: SessionId | null,
): SessionId {
  const normCwd = canonicalFsPath(cwd) || cwd;
  acpStore.getState().addWorkspace(normCwd, { internal: true });
  const existing = acpStore.getState().workspaces.get(normCwd)?.sessions.get(QUICK_CHAT_DRAFT_ID);
  if (!existing || existing.agentId !== agentId) {
    acpStore.getState().addSession({
      id: QUICK_CHAT_DRAFT_ID,
      cwd: normCwd,
      agentId,
      loaded: true,
      updatedAt: new Date().toISOString(),
    });
  }
  sessionStore.getState().ensureSession(QUICK_CHAT_DRAFT_ID);

  const prevSession = inheritFromSessionId
    ? sessionStore.getState().sessions.get(inheritFromSessionId)
    : undefined;
  const agent = acpStore.getState().agents.get(agentId);

  const inheritedOptions = prevSession?.configOptions?.length
    ? prevSession.configOptions
    : agent?.configOptions;
  if (inheritedOptions?.length) {
    sessionStore.getState().setConfigOptions(QUICK_CHAT_DRAFT_ID, inheritedOptions);
    if (prevSession?.configOptions?.length) {
      for (const opt of prevSession.configOptions) {
        if (opt.type === 'select' && typeof opt.currentValue === 'string') {
          setDraftConfigOverride(QUICK_CHAT_DRAFT_ID, opt.id, opt.currentValue);
        } else if (opt.type === 'boolean' && typeof opt.currentValue === 'boolean') {
          setDraftConfigOverride(QUICK_CHAT_DRAFT_ID, opt.id, opt.currentValue);
        }
      }
    }
  }

  const inheritedCommands = prevSession?.availableCommands?.length
    ? prevSession.availableCommands
    : agent?.availableCommands;
  if (inheritedCommands?.length) {
    sessionStore.getState().setAvailableCommands(QUICK_CHAT_DRAFT_ID, inheritedCommands);
  }

  return QUICK_CHAT_DRAFT_ID;
}

/**
 * Ensure the active Quick Chat target (latest unsealed real segment, or
 * `draft:quick-chat` when empty/cleared) is registered in `acpStore` under
 * Quick Chat's internal `cwd`, and return its SessionId.
 */
export function prepareQuickChatSession(
  cwd: string,
  segments: readonly HostQuickChatSegment[],
  agentId: string,
): SessionId {
  const normCwd = canonicalFsPath(cwd) || cwd;
  const activeSeg = getQuickChatActiveSegment(segments);
  if (!activeSeg) {
    const prevSeg = segments.length > 0 ? segments[segments.length - 1] : null;
    return ensureQuickChatDraft(normCwd, agentId, prevSeg?.sessionId ?? null);
  }
  acpStore.getState().addWorkspace(normCwd, { internal: true });
  const existing = acpStore.getState().workspaces.get(normCwd)?.sessions.get(activeSeg.sessionId);
  if (!existing) {
    acpStore.getState().addSession({
      id: activeSeg.sessionId,
      cwd: normCwd,
      agentId,
      loaded: false,
      updatedAt: activeSeg.createdAt,
    });
  }
  return activeSeg.sessionId;
}

/**
 * Seal the active Quick Chat segment on the host and transition the active view
 * to `draft:quick-chat` with inherited model/effort/permission config.
 */
export async function performClearQuickChatContext(
  currentSessionId: SessionId,
  adapter?: PlatformQuickChat,
): Promise<SessionId | null> {
  if (!currentSessionId || currentSessionId === QUICK_CHAT_DRAFT_ID) return null;
  if (quickChatStore.getState().clearing) return null;
  if (sessionStore.getState().sessions.get(currentSessionId)?.isStreaming) return null;

  const state = acpStore.getState();
  const wsCwd = findWorkspaceBySession(state.workspaces, currentSessionId);
  const agentId =
    (wsCwd ? state.workspaces.get(wsCwd)?.sessions.get(currentSessionId)?.agentId : null) ??
    resolveQuickChatAgentId();
  if (!agentId) return null;

  const updated = await quickChatStore.getState().clearContext(adapter);
  const cwd = updated?.cwd ?? quickChatStore.getState().cwd;
  if (!cwd) return null;

  ensureQuickChatDraft(cwd, agentId, currentSessionId);
  acpStore.getState().setActiveSession(QUICK_CHAT_DRAFT_ID);
  return QUICK_CHAT_DRAFT_ID;
}

/**
 * Shared UI action used by both `SessionPanes` and standalone `ChatView` headers
 * (plus `/clear`) so toast feedback and error handling never drift.
 */
export async function clearQuickChatContextWithFeedback(
  currentSessionId: SessionId,
  adapter: PlatformQuickChat | undefined,
  isZh: boolean,
): Promise<SessionId | null> {
  try {
    const nextId = await performClearQuickChatContext(currentSessionId, adapter);
    if (nextId) {
      showToast({
        kind: 'info',
        message: isZh
          ? '上下文已清除，下一条消息将开启新上下文'
          : 'Context cleared; next message starts a fresh session',
      });
    }
    return nextId;
  } catch (err) {
    showToast({
      kind: 'error',
      message:
        err instanceof Error && err.message
          ? err.message
          : isZh
            ? '清除上下文失败，请重试'
            : 'Failed to clear context',
    });
    return null;
  }
}
