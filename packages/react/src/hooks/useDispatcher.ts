import { create } from 'zustand';
import {
  acpStore,
  canonicalFsPath,
  isSameFsPath,
  sessionStore,
} from '@acp-components/core';
import type { SessionId } from '@acp-components/core';
import type {
  HostDispatcherEvent,
  HostDispatcherSegment,
  HostDispatcherState,
  HostManagedProject,
  HostManagedTask,
  PlatformDispatcher,
} from '../context/PlatformContext';
import { setDraftConfigOverride } from '../utils/draftSessions';
import { showToast } from './useToast';

export const DISPATCHER_DRAFT_ID: SessionId = 'draft:dispatcher';

export type SidebarColumnTab = 'workspaces' | 'tasks';

export interface DispatcherStoreState {
  cwd: string | null;
  revision: number;
  segments: HostDispatcherSegment[];
  projects: HostManagedProject[];
  tasks: HostManagedTask[];
  hydrated: boolean;
  loading: boolean;
  clearing: boolean;
  /** Which sidebar list tab is currently visible ('workspaces' preserves existing default). */
  sidebarTab: SidebarColumnTab;
  /** Staged task currently popped open in the Pre-flight confirmation dialog. */
  activeStagedTaskId: string | null;
  /** Pending focus request emitted by the Dispatcher Agent for an active real sessionId. */
  pendingFocusSessionId: SessionId | null;

  setSidebarTab: (tab: SidebarColumnTab) => void;
  openStagedTask: (taskId: string | null) => void;
  clearPendingFocusSession: () => void;
  applyHostState: (state: HostDispatcherState) => void;
  hydrateFromServer: (
    adapter?: PlatformDispatcher,
    options?: { minRevision?: number; force?: boolean },
  ) => Promise<HostDispatcherState | null>;
  appendSegment: (
    sessionId: string,
    adapter?: PlatformDispatcher,
  ) => Promise<HostDispatcherState | null>;
  clearContext: (adapter?: PlatformDispatcher) => Promise<HostDispatcherState | null>;
  updateTask: (
    taskId: string,
    patch: Parameters<PlatformDispatcher['updateTask']>[1],
    adapter?: PlatformDispatcher,
  ) => Promise<HostManagedTask | null>;
  deleteTask: (
    taskId: string,
    options: Parameters<PlatformDispatcher['deleteTask']>[1],
    adapter?: PlatformDispatcher,
  ) => Promise<boolean>;
  handleHostEvent: (event: HostDispatcherEvent, adapter?: PlatformDispatcher) => void;
  __resetForTests: () => void;
}

let inFlightHydrate: Promise<HostDispatcherState | null> | null = null;

/**
 * Single canonical registration helper for a managed task workspace & session.
 * Uses `canonicalFsPath`, preserves any existing user-visible workspace (never
 * demotes it to `internal: true`), and defaults to `resolveDispatcherAgentId()`.
 */
export function ensureManagedTaskInStore(
  task: Pick<HostManagedTask, 'cwd' | 'sessionId' | 'title' | 'updatedAt'>,
  agentIdOverride?: string | null,
): string | null {
  const normCwd = canonicalFsPath(task.cwd) || task.cwd;
  if (!normCwd) return null;
  const state = acpStore.getState();
  if (!state.workspaces.has(normCwd)) {
    acpStore.getState().addWorkspace(normCwd, { internal: true });
  }
  if (!task.sessionId) return normCwd;
  const agentId = agentIdOverride ?? resolveDispatcherAgentId();
  if (!agentId) return normCwd;
  const ws = acpStore.getState().workspaces.get(normCwd);
  if (!ws?.sessions.has(task.sessionId)) {
    acpStore.getState().addSession({
      id: task.sessionId,
      cwd: normCwd,
      agentId,
      title: task.title,
      updatedAt: task.updatedAt,
      loaded: false,
    });
  }
  return normCwd;
}

function ensureInternalWorkspacesForTasks(tasks: readonly HostManagedTask[], agentId: string | null): void {
  if (!agentId) return;
  for (const task of tasks) {
    if (!task.sessionId) continue;
    ensureManagedTaskInStore(task, agentId);
  }
}

export function resolveDispatcherAgentId(): string | null {
  const agents = acpStore.getState().agents;
  if (agents.has('agy')) return 'agy';
  const connected = Array.from(agents.values()).find((a) => a.status === 'connected');
  if (connected) return connected.id;
  return Array.from(agents.keys())[0] ?? null;
}

export const dispatcherStore = create<DispatcherStoreState>((set, get) => ({
  cwd: null,
  revision: 0,
  segments: [],
  projects: [],
  tasks: [],
  hydrated: false,
  loading: false,
  clearing: false,
  sidebarTab: 'workspaces',
  activeStagedTaskId: null,
  pendingFocusSessionId: null,

  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  openStagedTask: (taskId) => set({ activeStagedTaskId: taskId }),
  clearPendingFocusSession: () => set({ pendingFocusSessionId: null }),

  applyHostState: (raw) => {
    const cur = get();
    // Monotonic revision guard: ignore stale slow responses that predate a newer applied state.
    if (cur.hydrated && typeof raw.revision === 'number' && raw.revision < cur.revision) {
      set({ loading: false });
      return;
    }
    const cwd = raw.cwd ? canonicalFsPath(raw.cwd) || raw.cwd : null;
    const prevActiveStaged = cur.activeStagedTaskId;
    const stillStaged =
      prevActiveStaged &&
      raw.tasks.some((t) => t.taskId === prevActiveStaged && t.status === 'staged')
        ? prevActiveStaged
        : null;
    set({
      cwd,
      revision: raw.revision,
      segments: raw.segments ?? [],
      projects: raw.projects ?? [],
      tasks: raw.tasks ?? [],
      hydrated: true,
      loading: false,
      activeStagedTaskId: stillStaged,
    });
    ensureInternalWorkspacesForTasks(raw.tasks ?? [], resolveDispatcherAgentId());
  },

  hydrateFromServer: async (adapter, options) => {
    if (!adapter) {
      set({ hydrated: true, loading: false });
      return null;
    }
    const minRevision = options?.minRevision ?? 0;
    const force = Boolean(options?.force);

    if (inFlightHydrate) {
      const first = await inFlightHydrate;
      const needsTrailingFetch =
        force || (minRevision > 0 && (!first || first.revision < minRevision));
      if (!needsTrailingFetch) return first;
      // Wait for any concurrently started trailing hydrate, or start a fresh one.
      return get().hydrateFromServer(adapter, { minRevision });
    }

    set({ loading: true });
    inFlightHydrate = adapter
      .load()
      .then((res) => {
        get().applyHostState(res);
        return res;
      })
      .catch((err) => {
        console.warn('[dispatcher] failed to load state:', err);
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
    if (adapter) {
      const next = await adapter.appendSegment(trimmed);
      get().applyHostState(next);
      return next;
    }
    return null;
  },

  clearContext: async (adapter) => {
    if (!adapter || get().clearing) return null;
    set({ clearing: true });
    try {
      const next = await adapter.clear();
      get().applyHostState(next);
      return next;
    } finally {
      set({ clearing: false });
    }
  },

  updateTask: async (taskId, patch, adapter) => {
    if (!adapter) return null;
    const { task, revision } = await adapter.updateTask(taskId, patch);
    set((prev) => ({
      revision: Math.max(prev.revision, revision),
      tasks: prev.tasks.map((t) => (t.taskId === task.taskId ? task : t)),
      activeStagedTaskId:
        prev.activeStagedTaskId === task.taskId && task.status !== 'staged'
          ? null
          : prev.activeStagedTaskId,
    }));
    ensureInternalWorkspacesForTasks([task], resolveDispatcherAgentId());
    return task;
  },

  deleteTask: async (taskId, options, adapter) => {
    if (!adapter) return false;
    const res = await adapter.deleteTask(taskId, options);
    set((prev) => ({
      revision: Math.max(prev.revision, res.revision),
      tasks: prev.tasks.filter((t) => t.taskId !== taskId),
      activeStagedTaskId: prev.activeStagedTaskId === taskId ? null : prev.activeStagedTaskId,
    }));
    return res.ok;
  },

  handleHostEvent: (event, adapter) => {
    const force = event.revision === 0;
    const minRevision = event.revision > 0 ? event.revision : 0;
    void get()
      .hydrateFromServer(adapter, { minRevision, force })
      .then((loaded) => {
        if (!loaded) return;
        if (event.type === 'task_staged' && event.taskId) {
          const staged = loaded.tasks.find(
            (t) => t.taskId === event.taskId && t.status === 'staged',
          );
          if (staged) {
            set({
              sidebarTab: 'tasks',
              activeStagedTaskId: staged.taskId,
            });
          }
        } else if (event.type === 'focus_target') {
          if (event.taskId) {
            const target = loaded.tasks.find((t) => t.taskId === event.taskId);
            if (target) {
              set({ sidebarTab: 'tasks' });
              if (target.status === 'staged') {
                set({ activeStagedTaskId: target.taskId });
              } else if (target.sessionId) {
                set({ pendingFocusSessionId: target.sessionId });
              }
              return;
            }
          }
          if (event.sessionId) {
            set({ pendingFocusSessionId: event.sessionId });
          }
        }
      });
  },

  __resetForTests: () => {
    inFlightHydrate = null;
    set({
      cwd: null,
      revision: 0,
      segments: [],
      projects: [],
      tasks: [],
      hydrated: false,
      loading: false,
      clearing: false,
      sidebarTab: 'workspaces',
      activeStagedTaskId: null,
      pendingFocusSessionId: null,
    });
  },
}));

export function getDispatcherActiveSegment(
  segments: readonly HostDispatcherSegment[] = dispatcherStore.getState().segments,
): HostDispatcherSegment | null {
  if (segments.length === 0) return null;
  const last = segments[segments.length - 1];
  return last && !last.clearedAt ? last : null;
}

export function isDispatcherWorkspace(
  cwd: string | null | undefined,
  dispatcherCwd: string | null | undefined = dispatcherStore.getState().cwd,
): boolean {
  if (!cwd || !dispatcherCwd) return false;
  return isSameFsPath(cwd, dispatcherCwd);
}

export function isDispatcherSessionId(
  sessionId: string | null | undefined,
  segments: readonly HostDispatcherSegment[] = dispatcherStore.getState().segments,
): boolean {
  if (!sessionId) return false;
  if (sessionId === DISPATCHER_DRAFT_ID) return true;
  return segments.some((s) => s.sessionId === sessionId);
}

export function findManagedTaskBySessionId(
  sessionId: string | null | undefined,
  tasks: readonly HostManagedTask[] = dispatcherStore.getState().tasks,
): HostManagedTask | null {
  if (!sessionId) return null;
  return tasks.find((t) => t.sessionId === sessionId) ?? null;
}

export function ensureDispatcherDraft(cwd: string, agentId: string): SessionId {
  const normCwd = canonicalFsPath(cwd) || cwd;
  acpStore.getState().addWorkspace(normCwd, { internal: true });
  const existing = acpStore.getState().workspaces.get(normCwd)?.sessions.get(DISPATCHER_DRAFT_ID);
  if (!existing) {
    const agent = acpStore.getState().agents.get(agentId);
    acpStore.getState().addSession({
      id: DISPATCHER_DRAFT_ID,
      cwd: normCwd,
      agentId,
      loaded: true,
      updatedAt: new Date().toISOString(),
    });
    sessionStore.getState().ensureSession(DISPATCHER_DRAFT_ID);
    if (agent?.configOptions?.length) {
      sessionStore.getState().setConfigOptions(DISPATCHER_DRAFT_ID, agent.configOptions);
    }
    if (agent?.availableCommands?.length) {
      sessionStore.getState().setAvailableCommands(DISPATCHER_DRAFT_ID, agent.availableCommands);
    }
  }
  return DISPATCHER_DRAFT_ID;
}

export function prepareDispatcherSession(
  cwd: string,
  segments: readonly HostDispatcherSegment[],
  agentId: string,
): SessionId {
  const normCwd = canonicalFsPath(cwd) || cwd;
  acpStore.getState().addWorkspace(normCwd, { internal: true });
  const activeSeg = getDispatcherActiveSegment(segments);
  if (!activeSeg) {
    return ensureDispatcherDraft(normCwd, agentId);
  }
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

export async function clearDispatcherContextWithFeedback(
  currentSessionId: SessionId,
  adapter: PlatformDispatcher | undefined,
  isZh: boolean,
): Promise<SessionId | null> {
  const prevConfig = sessionStore.getState().sessions.get(currentSessionId)?.configOptions ?? [];
  let nextState: HostDispatcherState | null = null;
  try {
    nextState = await dispatcherStore.getState().clearContext(adapter);
  } catch (err) {
    console.warn('[dispatcher] clearContext failed:', err);
    nextState = null;
  }
  if (!nextState) {
    showToast({
      kind: 'error',
      message: isZh ? '清除总控台上下文失败，请重试' : 'Failed to clear Dispatcher context',
    });
    return null;
  }
  const agentId = resolveDispatcherAgentId();
  let nextId: SessionId | null = null;
  if (agentId) {
    const draftId = ensureDispatcherDraft(nextState.cwd, agentId);
    if (prevConfig.length > 0) {
      sessionStore.getState().setConfigOptions(draftId, prevConfig);
    }
    for (const opt of prevConfig) {
      setDraftConfigOverride(draftId, opt.id, opt.currentValue);
    }
    acpStore.getState().setActiveSession(draftId);
    nextId = draftId;
  }
  showToast({
    kind: 'info',
    message: isZh ? '已清除总控台上下文' : 'Dispatcher context cleared',
  });
  return nextId;
}
