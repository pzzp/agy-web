import { createStore } from 'zustand/vanilla';
import type { SessionMeta, AgentConnection, WorkspaceState } from '../types';
import type { SessionId, SessionInfo } from '../types';
import { sessionStore } from './sessionStore';

interface PendingAuth {
  agentId: string;
}

export function findWorkspaceBySession(
  workspaces: Map<string, WorkspaceState>,
  sessionId: SessionId,
): string | null {
  for (const [cwd, ws] of workspaces) {
    if (ws.sessions.has(sessionId)) return cwd;
  }
  return null;
}

function normalizeCwd(cwd: string): string {
  if (!cwd) return cwd;
  const trimmed = cwd.replace(/[/\\]+$/, '');
  if (!trimmed) return cwd.startsWith('\\') ? '\\' : '/';
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}${cwd[2] || '/'}`;
  return trimmed;
}

function findWorkspaceKey(workspaces: Map<string, WorkspaceState>, cwd: string): string | null {
  if (workspaces.has(cwd)) return cwd;
  const target = normalizeCwd(cwd);
  for (const key of workspaces.keys()) {
    if (normalizeCwd(key) === target) return key;
  }
  return null;
}

function createWorkspace(cwd: string, internal?: boolean): WorkspaceState {
  return internal
    ? { cwd, internal: true, sessions: new Map(), sessionListCursors: new Map() }
    : { cwd, sessions: new Map(), sessionListCursors: new Map() };
}

function pickNewerIso(existing?: string, incoming?: string): string | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const existingMs = Date.parse(existing);
  const incomingMs = Date.parse(incoming);
  if (Number.isNaN(existingMs)) return incoming;
  if (Number.isNaN(incomingMs)) return existing;
  return incomingMs >= existingMs ? incoming : existing;
}

interface AcpStoreState {
  agents: Map<string, AgentConnection>;
  workspaces: Map<string, WorkspaceState>;
  activeSessionId: SessionId | null;
  pendingAuth: PendingAuth | null;

  addWorkspace: (cwd: string, options?: { internal?: boolean }) => void;
  removeWorkspace: (cwd: string) => void;
  reorderWorkspaces: (orderedCwds: string[]) => void;

  addAgent: (agent: AgentConnection) => void;
  removeAgent: (id: string) => void;
  updateAgent: (id: string, update: Partial<AgentConnection>) => void;

  setSessions: (
    sessions: SessionInfo[],
    agentId: string,
    cwd: string,
    preserveSessionIds?: ReadonlySet<SessionId>,
  ) => void;
  appendSessions: (sessions: SessionInfo[], agentId: string, cwd: string, nextCursor: string | null) => void;
  markSessionsUnloaded: (keepLoadedIds?: ReadonlySet<SessionId>, agentId?: string) => void;
  addSession: (session: SessionMeta) => void;
  removeSession: (id: SessionId) => void;
  updateSession: (id: SessionId, update: Partial<SessionMeta>) => void;
  setActiveSession: (id: SessionId | null) => void;

  setAuthRequired: (agentId: string) => void;
  clearAuthRequired: () => void;
}

export const acpStore = createStore<AcpStoreState>((set) => ({
  agents: new Map(),
  workspaces: new Map(),
  activeSessionId: null,
  pendingAuth: null,

  // --- Workspace management ---

  addWorkspace: (cwd, options) =>
    set((state) => {
      const existing = state.workspaces.get(cwd);
      if (existing) {
        const nextInternal = Boolean(options?.internal);
        if (nextInternal !== Boolean(existing.internal)) {
          const next = new Map(state.workspaces);
          next.set(cwd, { ...existing, internal: nextInternal });
          return { workspaces: next };
        }
        return state;
      }
      const next = new Map(state.workspaces);
      next.set(cwd, createWorkspace(cwd, options?.internal));
      return { workspaces: next };
    }),

  removeWorkspace: (cwd) => {
    const removedSessionIds: SessionId[] = [];
    const wsBefore = acpStore.getState().workspaces.get(cwd);
    if (wsBefore) {
      for (const sid of wsBefore.sessions.keys()) {
        removedSessionIds.push(sid);
      }
    }

    set((state) => {
      const ws = state.workspaces.get(cwd);
      if (!ws) return state;

      // If the global active session belongs to this workspace, clear it
      let activeSessionId = state.activeSessionId;
      if (activeSessionId && ws.sessions.has(activeSessionId)) {
        activeSessionId = null;
      }

      const next = new Map(state.workspaces);
      next.delete(cwd);

      if (activeSessionId !== state.activeSessionId) {
        return { workspaces: next, activeSessionId: null };
      }
      return { workspaces: next };
    });

    for (const sid of removedSessionIds) {
      sessionStore.getState().removeSession(sid);
    }
  },

  reorderWorkspaces: (orderedCwds) =>
    set((state) => {
      if (state.workspaces.size <= 1 || orderedCwds.length === 0) return state;
      const currentKeys = Array.from(state.workspaces.keys());
      const next = new Map<string, WorkspaceState>();
      for (const raw of orderedCwds) {
        const key = findWorkspaceKey(state.workspaces, raw);
        if (key && !next.has(key)) {
          next.set(key, state.workspaces.get(key)!);
        }
      }
      for (const [key, ws] of state.workspaces) {
        if (!next.has(key)) next.set(key, ws);
      }
      const nextKeys = Array.from(next.keys());
      if (
        nextKeys.length === currentKeys.length &&
        nextKeys.every((k, i) => k === currentKeys[i])
      ) {
        return state;
      }
      return { workspaces: next };
    }),

  // --- Agent management ---

  addAgent: (agent) =>
    set((state) => {
      const next = new Map(state.agents);
      next.set(agent.id, agent);
      return { agents: next };
    }),

  removeAgent: (id) => {
    // Snapshot the sessions owned by this agent before mutating, so their
    // message cache in `sessionStore` can be dropped AFTER the `set` (the
    // reducer must stay pure — no cross-store writes inside it). Without this,
    // messages/plan/tool-calls survive as orphans once the agent and its
    // session meta are gone. Mirrors the per-session cleanup in
    // `deleteSession`/`closeSession` (acpStore + sessionStore).
    const orphanedSessionIds: SessionId[] = [];
    for (const [, ws] of acpStore.getState().workspaces) {
      for (const [sid, meta] of ws.sessions) {
        if (meta.agentId === id) orphanedSessionIds.push(sid);
      }
    }

    set((state) => {
      const next = new Map(state.agents);
      next.delete(id);

      const nextWorkspaces = new Map(state.workspaces);
      for (const [cwd, ws] of state.workspaces) {
        const nextSessions = new Map(ws.sessions);
        const cursors = new Map(ws.sessionListCursors);
        const hadCursor = cursors.delete(id);
        let changed = false;
        for (const [sid, meta] of ws.sessions) {
          if (meta.agentId === id) {
            nextSessions.delete(sid);
            changed = true;
          }
        }
        if (changed || hadCursor) {
          nextWorkspaces.set(cwd, { ...ws, sessions: nextSessions, sessionListCursors: cursors });
        }
      }

      // If the global active session was removed, clear it
      let activeSessionId = state.activeSessionId;
      if (activeSessionId) {
        let found = false;
        for (const [, ws] of nextWorkspaces) {
          if (ws.sessions.has(activeSessionId)) {
            found = true;
            break;
          }
        }
        if (!found) activeSessionId = null;
      }

      return {
        agents: next,
        workspaces: nextWorkspaces,
        ...(activeSessionId !== state.activeSessionId ? { activeSessionId: null } : {}),
      };
    });

    // Drop the orphaned sessions' message caches now that the meta is gone.
    for (const sid of orphanedSessionIds) {
      sessionStore.getState().removeSession(sid);
    }
  },

  updateAgent: (id, update) =>
    set((state) => {
      const existing = state.agents.get(id);
      if (!existing) return state;
      const next = new Map(state.agents);
      next.set(id, { ...existing, ...update });
      return { agents: next };
    }),

  // --- Session management ---

  setSessions: (sessions, agentId, cwd, preserveSessionIds) => {
    const targetCwd = normalizeCwd(cwd);
    const matchingSessions = sessions.filter((s) => !s.cwd || normalizeCwd(s.cwd) === targetCwd);

    // Snapshot the sessions being DROPPED by this replace (i.e. owned by this
    // agent but absent from the new list) BEFORE mutating, so their message
    // cache in `sessionStore` can be dropped AFTER the `set` (the reducer must
    // stay pure — no cross-store writes inside it). Sessions that survive the
    // replace (same id reappears in `sessions`) keep their cache — only truly
    // removed ids are pruned. Mirrors the per-session cleanup in `removeAgent`.
    const droppedSessionIds: SessionId[] = [];
    const currentState = acpStore.getState();
    const activeSid = currentState.activeSessionId;
    const wsKey = findWorkspaceKey(currentState.workspaces, cwd);
    const wsBefore = wsKey ? currentState.workspaces.get(wsKey) : undefined;
    if (wsBefore) {
      const survivorIds = new Set(matchingSessions.map((s) => s.sessionId));
      for (const [sid, meta] of wsBefore.sessions) {
        // Keep activeSessionId, local draft sessions, and explicitly preserved
        // sessions (e.g. visible split panes) intact across page-1 reconnect
        // refreshes so sessions originally loaded from page 2+ or local drafts
        // are not orphaned.
        const isPreserved =
          sid === activeSid || sid.startsWith('draft:') || Boolean(preserveSessionIds?.has(sid));
        if (meta.agentId === agentId && !survivorIds.has(sid) && !isPreserved) {
          droppedSessionIds.push(sid);
        }
      }
    }

    set((state) => {
      const next = new Map(state.workspaces);
      const resolvedKey = findWorkspaceKey(next, cwd);
      const ws = resolvedKey ? next.get(resolvedKey) : undefined;
      if (!ws || !resolvedKey) return state;
      const nextSessions = new Map(ws.sessions);
      const prevLoaded = new Map<SessionId, boolean>();
      const prevUpdatedAt = new Map<SessionId, string | undefined>();
      const preservedMetas: SessionMeta[] = [];
      for (const [sid, meta] of ws.sessions) {
        if (meta.agentId === agentId) {
          prevLoaded.set(sid, meta.loaded);
          prevUpdatedAt.set(sid, meta.updatedAt);
          if (sid === state.activeSessionId || sid.startsWith('draft:') || preserveSessionIds?.has(sid)) {
            preservedMetas.push(meta);
          }
          nextSessions.delete(sid);
        }
      }
      for (const s of matchingSessions) {
        nextSessions.set(s.sessionId, {
          id: s.sessionId,
          title: s.title ?? undefined,
          cwd: s.cwd,
          updatedAt: pickNewerIso(prevUpdatedAt.get(s.sessionId), s.updatedAt ?? undefined),
          additionalDirectories: s.additionalDirectories,
          archived: s.archived,
          _meta: s._meta,
          agentId,
          loaded: prevLoaded.get(s.sessionId) ?? false,
        });
      }
      for (const preserved of preservedMetas) {
        if (!nextSessions.has(preserved.id)) {
          nextSessions.set(preserved.id, preserved);
        }
      }
      const cursors = new Map(ws.sessionListCursors);
      cursors.delete(agentId);
      next.set(resolvedKey, { ...ws, sessions: nextSessions, sessionListCursors: cursors });
      return { workspaces: next };
    });

    // Drop the truly-removed sessions' message caches now that the meta is gone.
    for (const sid of droppedSessionIds) {
      sessionStore.getState().removeSession(sid);
    }
  },

  appendSessions: (sessions, agentId, cwd, nextCursor) =>
    set((state) => {
      const next = new Map(state.workspaces);
      const resolvedKey = findWorkspaceKey(next, cwd);
      const ws = resolvedKey ? next.get(resolvedKey) : undefined;
      if (!ws || !resolvedKey) return state;
      const targetCwd = normalizeCwd(cwd);
      const matchingSessions = sessions.filter((s) => !s.cwd || normalizeCwd(s.cwd) === targetCwd);
      const nextSessions = new Map(ws.sessions);
      for (const s of matchingSessions) {
        const existing = ws.sessions.get(s.sessionId);
        nextSessions.set(s.sessionId, {
          id: s.sessionId,
          title: s.title ?? undefined,
          cwd: s.cwd,
          updatedAt: pickNewerIso(existing?.updatedAt, s.updatedAt ?? undefined),
          additionalDirectories: s.additionalDirectories,
          archived: s.archived,
          _meta: s._meta,
          agentId,
          loaded: existing?.loaded ?? false,
        });
      }
      const cursors = new Map(ws.sessionListCursors);
      if (nextCursor !== null) {
        cursors.set(agentId, nextCursor);
      } else {
        cursors.delete(agentId);
      }
      next.set(resolvedKey, { ...ws, sessions: nextSessions, sessionListCursors: cursors });
      return { workspaces: next };
    }),

  markSessionsUnloaded: (keepLoadedIds, agentId) =>
    set((state) => {
      let anyChanged = false;
      const nextWorkspaces = new Map(state.workspaces);
      for (const [cwd, ws] of state.workspaces) {
        let wsChanged = false;
        const nextSessions = new Map(ws.sessions);
        for (const [sid, meta] of ws.sessions) {
          if (agentId !== undefined && meta.agentId !== agentId) continue;
          if (sid.startsWith('draft:') || keepLoadedIds?.has(sid)) continue;
          if (meta.loaded) {
            nextSessions.set(sid, { ...meta, loaded: false });
            wsChanged = true;
            anyChanged = true;
          }
        }
        if (wsChanged) {
          nextWorkspaces.set(cwd, { ...ws, sessions: nextSessions });
        }
      }
      return anyChanged ? { workspaces: nextWorkspaces } : state;
    }),

  addSession: (session) =>
    set((state) => {
      const next = new Map(state.workspaces);
      const resolvedKey = findWorkspaceKey(next, session.cwd);
      const ws = resolvedKey ? next.get(resolvedKey) : undefined;
      if (!ws || !resolvedKey) return state;
      const nextSessions = new Map(ws.sessions);
      nextSessions.set(session.id, session);
      next.set(resolvedKey, { ...ws, sessions: nextSessions });
      return { workspaces: next };
    }),

  removeSession: (id) =>
    set((state) => {
      const cwd = findWorkspaceBySession(state.workspaces, id);
      if (!cwd) return state;
      const next = new Map(state.workspaces);
      const ws = next.get(cwd)!;
      const nextSessions = new Map(ws.sessions);
      nextSessions.delete(id);
      next.set(cwd, { ...ws, sessions: nextSessions });

      if (state.activeSessionId === id) {
        return { workspaces: next, activeSessionId: null };
      }
      return { workspaces: next };
    }),

  updateSession: (id, update) =>
    set((state) => {
      const cwd = findWorkspaceBySession(state.workspaces, id);
      if (!cwd) return state;
      const next = new Map(state.workspaces);
      const ws = next.get(cwd)!;
      const existing = ws.sessions.get(id);
      if (!existing) return state;
      const nextSessions = new Map(ws.sessions);
      nextSessions.set(id, { ...existing, ...update });
      next.set(cwd, { ...ws, sessions: nextSessions });
      return { workspaces: next };
    }),

  setActiveSession: (id) =>
    set((state) => {
      if (state.activeSessionId === id) return state;

      if (id === null) {
        return { activeSessionId: null };
      }

      // Validate session exists in some workspace
      const cwd = findWorkspaceBySession(state.workspaces, id);
      if (!cwd) return state;

      return { activeSessionId: id };
    }),

  setAuthRequired: (agentId) => set({ pendingAuth: { agentId } }),
  clearAuthRequired: () => set({ pendingAuth: null }),
}));
