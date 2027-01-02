import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { acpStore, sessionStore, subscribeHostActivity } from '@acp-components/core';
import type { AgentTerminalState, Message, ToolCallState } from '@acp-components/core';
import type {
  HostSessionActivity,
  HostSessionBackgroundTask,
  HostSessionRuntime,
  PlatformSessionInspector,
} from '../context/PlatformContext';
import { useAcpStore } from './useAcpStore';
import { getQuickChatActiveSegment, quickChatStore } from './useQuickChat';
import { dispatcherStore, getDispatcherActiveSegment } from './useDispatcher';

interface SessionActivityStoreState {
  bySession: Record<string, HostSessionActivity>;
  hydrated: boolean;
  epoch: number;
  runtimeRevisions: Record<string, number>;
  setSessionActivity: (sessionId: string, activity: HostSessionActivity | null) => void;
  replaceAll: (next: Record<string, HostSessionActivity>) => void;
  bumpRuntimeRevision: (sessionId: string) => void;
}

function isSameActivity(a: HostSessionActivity, b: HostSessionActivity): boolean {
  return (
    a.runningTasks === b.runningTasks &&
    a.runningSubagents === b.runningSubagents &&
    a.activePrompt === b.activePrompt &&
    Boolean(a.pendingPermission) === Boolean(b.pendingPermission)
  );
}

function isSameActivityMap(
  a: Record<string, HostSessionActivity>,
  b: Record<string, HostSessionActivity>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const vb = b[key];
    if (!vb || !isSameActivity(a[key], vb)) return false;
  }
  return true;
}

const MAX_RUNTIME_CACHE_ENTRIES = 80;
const hostRuntimeCache = new Map<string, HostSessionRuntime>();
const inFlightRuntimeFetches = new Map<
  string,
  { inspector: PlatformSessionInspector; promise: Promise<HostSessionRuntime | null> }
>();

export function getCachedSessionRuntime(sessionId: string): HostSessionRuntime | undefined {
  return hostRuntimeCache.get(sessionId);
}

export function setCachedSessionRuntime(sessionId: string, info: HostSessionRuntime): void {
  if (!sessionId) return;
  if (hostRuntimeCache.has(sessionId)) {
    hostRuntimeCache.delete(sessionId);
  }
  hostRuntimeCache.set(sessionId, info);
  if (hostRuntimeCache.size > MAX_RUNTIME_CACHE_ENTRIES) {
    const oldest = hostRuntimeCache.keys().next().value;
    if (oldest !== undefined) hostRuntimeCache.delete(oldest);
  }
}

export function clearSessionRuntimeCache(): void {
  hostRuntimeCache.clear();
  inFlightRuntimeFetches.clear();
}

/**
 * Fetch host runtime (subagents, background tasks, usage) and populate the
 * in-memory runtime cache. Deduplicates concurrent in-flight requests for the
 * same `(inspector, sessionId)` unless `force` is set.
 */
export function prefetchSessionRuntime(
  inspector: PlatformSessionInspector | undefined,
  sessionId: string,
  options?: { force?: boolean },
): Promise<HostSessionRuntime | null> {
  if (!inspector || !sessionId || sessionId.startsWith('draft:')) {
    return Promise.resolve(null);
  }
  const existing = inFlightRuntimeFetches.get(sessionId);
  if (!options?.force && existing && existing.inspector === inspector) {
    return existing.promise;
  }
  const promise = inspector
    .getRuntime(sessionId)
    .then((info) => {
      setCachedSessionRuntime(sessionId, info);
      return info;
    })
    .catch(() => null)
    .finally(() => {
      const cur = inFlightRuntimeFetches.get(sessionId);
      if (cur?.promise === promise) {
        inFlightRuntimeFetches.delete(sessionId);
      }
    });
  inFlightRuntimeFetches.set(sessionId, { inspector, promise });
  return promise;
}

export const sessionActivityStore = create<SessionActivityStoreState>((set) => ({
  bySession: {},
  hydrated: false,
  epoch: 0,
  runtimeRevisions: {},

  setSessionActivity: (sessionId, activity) =>
    set((state) => {
      const prev = state.bySession[sessionId];
      // Preserve existing pendingPermission badge when callers omit it (e.g.
      // 3s /runtime polls that only know tasks/subagents/activePrompt).
      const mergedActivity: HostSessionActivity | null = activity
        ? activity.pendingPermission === undefined && prev?.pendingPermission
          ? { ...activity, pendingPermission: true }
          : activity
        : null;
      const active =
        mergedActivity &&
        (mergedActivity.runningTasks > 0 ||
          mergedActivity.runningSubagents > 0 ||
          mergedActivity.activePrompt ||
          Boolean(mergedActivity.pendingPermission));
      if (!active) {
        if (!prev) return activity === null ? { epoch: state.epoch + 1 } : state;
        const copy = { ...state.bySession };
        delete copy[sessionId];
        return { bySession: copy, epoch: state.epoch + 1 };
      }
      if (prev && isSameActivity(prev, mergedActivity)) {
        return state;
      }
      return {
        bySession: { ...state.bySession, [sessionId]: mergedActivity },
        epoch: state.epoch + 1,
      };
    }),

  replaceAll: (next) =>
    set((state) => {
      if (isSameActivityMap(state.bySession, next)) {
        return state.hydrated ? state : { hydrated: true };
      }
      return { bySession: next, hydrated: true, epoch: state.epoch + 1 };
    }),

  bumpRuntimeRevision: (sessionId) =>
    set((state) => ({
      epoch: state.epoch + 1,
      runtimeRevisions: {
        ...state.runtimeRevisions,
        [sessionId]: (state.runtimeRevisions[sessionId] ?? 0) + 1,
      },
    })),
}));

function normalizeCommandText(cmd?: string | null): string {
  return (cmd ?? '').replace(/\s+/g, ' ').trim();
}

export interface MergedSessionTask {
  id: string;
  shortId?: string;
  label: string;
  commandLine?: string;
  status: 'running' | 'completed' | 'cancelled';
  createdAt?: string;
  completedAt?: string;
  logPath?: string;
  tail?: string;
}

function commandsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 12 && b.startsWith(a)) return true;
  if (b.length >= 12 && a.startsWith(b)) return true;
  return false;
}

/**
 * Collect tool calls belonging only to the latest conversation turn (agent
 * messages after the most recent user message). Commands launched in earlier
 * turns cannot still be running in the foreground — any that outlived their
 * turn are tracked authoritatively as host background tasks.
 */
export function extractCurrentTurnToolCalls(messages: readonly Message[]): ToolCallState[] {
  if (messages.length === 0) return [];
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') break;
    start = i;
  }
  const out: ToolCallState[] = [];
  for (let i = start; i < messages.length; i++) {
    for (const part of messages[i].parts) {
      if (part.type === 'tool_calls') {
        out.push(...part.toolCalls);
      }
    }
  }
  return out;
}

/**
 * Merge live ACP execution tool calls / terminals with host-inspected background
 * tasks into a single deduplicated list, preferring the richer host task record
 * (which carries `taskId`, `createdAt`, `logPath`, and live `tail`) whenever a
 * running ACP `run_command` has already backgrounded into a host task.
 */
export function mergeSessionTasks(
  pendingToolCalls: readonly ToolCallState[],
  terminals: readonly AgentTerminalState[],
  hostTasks: readonly HostSessionBackgroundTask[],
  fallbackLabel = 'Running command',
): MergedSessionTask[] {
  const runningHost: HostSessionBackgroundTask[] = [];
  const finishedHost: HostSessionBackgroundTask[] = [];
  const seenHostIds = new Set<string>();
  for (const ht of hostTasks) {
    if (seenHostIds.has(ht.taskId)) continue;
    seenHostIds.add(ht.taskId);
    if (ht.status === 'running') runningHost.push(ht);
    else finishedHost.push(ht);
  }

  const matchesRunningHost = (
    id: string,
    label: string,
    commandLine?: string,
  ): boolean => {
    const normCmd = normalizeCommandText(commandLine);
    const normLabel = normalizeCommandText(label);
    return runningHost.some((ht) => {
      if (ht.taskId === id || (ht.toolCallId && ht.toolCallId === id)) return true;
      const htCmd = normalizeCommandText(ht.commandLine);
      if (normCmd && htCmd && commandsOverlap(normCmd, htCmd)) return true;
      const htSummary = normalizeCommandText(ht.summary);
      if (normLabel && htSummary && normLabel === htSummary) return true;
      return false;
    });
  };

  const matchesFinishedHostId = (id: string): boolean =>
    finishedHost.some((ht) => ht.taskId === id || (ht.toolCallId && ht.toolCallId === id));

  const localRunning: MergedSessionTask[] = [];
  const seenLocal = new Set<string>();

  for (const tc of pendingToolCalls) {
    const running = tc.status === 'in_progress' || tc.status === 'pending';
    const isExec = tc.kind === 'execute' || tc.name === 'run_command';
    if (!running || !isExec || seenLocal.has(tc.toolCallId)) continue;
    const input = (tc.rawInput ?? (tc as unknown as Record<string, unknown>).args) as
      | { toolSummary?: string; CommandLine?: string }
      | undefined;
    const label =
      input?.toolSummary ||
      tc.title ||
      input?.CommandLine?.slice(0, 90) ||
      fallbackLabel;
    if (
      matchesRunningHost(tc.toolCallId, label, input?.CommandLine) ||
      matchesFinishedHostId(tc.toolCallId)
    ) {
      continue;
    }
    seenLocal.add(tc.toolCallId);
    localRunning.push({
      id: tc.toolCallId,
      label,
      commandLine: input?.CommandLine,
      status: 'running',
    });
  }

  for (const term of terminals) {
    if (term.exitStatus || seenLocal.has(term.terminalId)) continue;
    const label = term.command || term.terminalId;
    if (matchesRunningHost(term.terminalId, label, term.command ?? undefined)) continue;
    seenLocal.add(term.terminalId);
    localRunning.push({
      id: term.terminalId,
      label,
      commandLine: term.command ?? undefined,
      status: 'running',
    });
  }

  const toItem = (ht: HostSessionBackgroundTask): MergedSessionTask => ({
    id: ht.taskId,
    shortId: ht.taskId,
    label: ht.summary || ht.taskId,
    commandLine: ht.commandLine,
    status: ht.status,
    createdAt: ht.createdAt,
    completedAt: ht.completedAt,
    logPath: ht.logPath,
    tail: ht.tail,
  });

  return [...localRunning, ...runningHost.map(toItem), ...finishedHost.map(toItem)];
}

/**
 * Mark any matching in-progress ACP toolCall or open agent terminal in `sessionStore`
 * as finished when a task is manually killed or confirmed already-exited on the host.
 */
export function resolveSessionLocalTask(
  sessionId: string,
  taskIds: Array<string | undefined>,
  commandLine: string | undefined,
  resolvedStatus: 'completed' | 'cancelled',
): void {
  const store = sessionStore.getState();
  const data = store.sessions.get(sessionId);
  if (!data) return;

  const idSet = new Set(taskIds.filter((id): id is string => Boolean(id && id.trim())));
  const normCmd = normalizeCommandText(commandLine);

  for (const tc of data.pendingToolCalls.values()) {
    const running = tc.status === 'in_progress' || tc.status === 'pending';
    if (!running) continue;
    const input = (tc.rawInput ?? (tc as unknown as Record<string, unknown>).args) as
      | { CommandLine?: string }
      | undefined;
    const tcCmd = normalizeCommandText(input?.CommandLine);
    const idMatches = idSet.has(tc.toolCallId);
    const cmdMatches = Boolean(normCmd && tcCmd && commandsOverlap(tcCmd, normCmd));
    if (idMatches || cmdMatches) {
      store.updateToolCall(sessionId, tc.toolCallId, {
        status: resolvedStatus === 'cancelled' ? 'failed' : 'completed',
      });
    }
  }

  for (const term of data.terminals.values()) {
    if (term.exitStatus) continue;
    const termCmd = normalizeCommandText(term.command);
    const idMatches = idSet.has(term.terminalId);
    const cmdMatches = Boolean(normCmd && termCmd && termCmd === normCmd);
    if (idMatches || cmdMatches) {
      store.updateTerminal(sessionId, {
        ...term,
        exitStatus: resolvedStatus === 'cancelled' ? { signal: 'SIGTERM' } : { exitCode: 0 },
      });
    }
  }
}

export function usePollSessionsActivity(inspector?: PlatformSessionInspector): void {
  const quickChatActiveId = quickChatStore(
    (s) => getQuickChatActiveSegment(s.segments)?.sessionId ?? null,
  );
  const dispatcherActiveId = dispatcherStore(
    (s) => getDispatcherActiveSegment(s.segments)?.sessionId ?? null,
  );
  const managedTaskSessionIdsKey = dispatcherStore((s) =>
    s.tasks
      .filter((t) => t.status !== 'archived' && t.sessionId)
      .map((t) => t.sessionId!)
      .join(','),
  );
  const sessionIds = useAcpStore(
    useShallow((s) => {
      const ids: string[] = [];
      for (const ws of s.workspaces.values()) {
        if (ws.internal) continue;
        for (const sid of ws.sessions.keys()) ids.push(sid);
      }
      if (quickChatActiveId && !ids.includes(quickChatActiveId)) {
        ids.push(quickChatActiveId);
      }
      if (dispatcherActiveId && !ids.includes(dispatcherActiveId)) {
        ids.push(dispatcherActiveId);
      }
      if (managedTaskSessionIdsKey) {
        for (const sid of managedTaskSessionIdsKey.split(',')) {
          if (sid && !ids.includes(sid)) ids.push(sid);
        }
      }
      return ids;
    }),
  );
  const idsKey = sessionIds.join(',');
  const sessionIdsRef = useRef(sessionIds);
  sessionIdsRef.current = sessionIds;

  // Persists across `idsKey` updates while the WS push source remains connected;
  // mounted independently of `idsKey` so cold-start initial `_acp/activity_update`
  // snapshots arriving before `session/list` are never dropped.
  const pushActiveRef = useRef(false);
  const pushAgentIdRef = useRef<string | null>(null);
  const staleStreamingMissesRef = useRef(new Map<string, number>());

  const hasHealthyPushConnection = () => {
    const agents = acpStore.getState().agents;
    const sourceAgentId = pushAgentIdRef.current;
    if (sourceAgentId) {
      return agents.get(sourceAgentId)?.status === 'connected';
    }
    for (const agent of agents.values()) {
      if (agent.status === 'connected') return true;
    }
    return false;
  };

  const reconcileStaleStreaming = (active: Record<string, HostSessionActivity>) => {
    const sessState = sessionStore.getState();
    const polledIds = new Set(sessionIdsRef.current);
    const staleStreamingMisses = staleStreamingMissesRef.current;
    for (const [sid, sData] of sessState.sessions) {
      if (!polledIds.has(sid) || !sData.isStreaming || sData.isLoadingHistory || sData.isSyncing) {
        staleStreamingMisses.delete(sid);
        continue;
      }
      const hostAct = active[sid];
      const hostBusy = Boolean(
        hostAct &&
          (hostAct.activePrompt ||
            hostAct.runningTasks > 0 ||
            hostAct.runningSubagents > 0 ||
            hostAct.pendingPermission),
      );
      if (hostBusy) {
        staleStreamingMisses.delete(sid);
      } else {
        const misses = (staleStreamingMisses.get(sid) ?? 0) + 1;
        if (misses >= 2) {
          staleStreamingMisses.delete(sid);
          sessState.setIsStreaming(sid, false);
        } else {
          staleStreamingMisses.set(sid, misses);
        }
      }
    }
  };

  // Top-level WS push & connection-liveness subscription (independent of `idsKey`).
  useEffect(() => {
    const unsubAgents = acpStore.subscribe((state) => {
      const sourceAgentId = pushAgentIdRef.current;
      if (sourceAgentId) {
        if (state.agents.get(sourceAgentId)?.status !== 'connected') {
          pushActiveRef.current = false;
          pushAgentIdRef.current = null;
        }
        return;
      }
      let anyConnected = false;
      for (const agent of state.agents.values()) {
        if (agent.status === 'connected') {
          anyConnected = true;
          break;
        }
      }
      if (!anyConnected) {
        pushActiveRef.current = false;
      }
    });

    // Consume event-driven `_acp/activity_update` pushes over WebSocket directly.
    // Bridge only emits `_acp/activity_update` on initial connect and state changes
    // (no periodic heartbeats), so once push is confirmed on a healthy WS connection,
    // HTTP polling stays suppressed until that WS connection drops.
    const unsubPush = subscribeHostActivity((pushed, sourceAgentId) => {
      if (sourceAgentId) {
        pushAgentIdRef.current = sourceAgentId;
      }
      pushActiveRef.current = hasHealthyPushConnection();
      const prevMap = sessionActivityStore.getState().bySession;
      const changedRuntimeIds: string[] = [];
      const allKeys = new Set([...Object.keys(prevMap), ...Object.keys(pushed)]);
      for (const sid of allKeys) {
        const prev = prevMap[sid];
        const next = pushed[sid];
        if (
          (prev?.runningTasks ?? 0) !== (next?.runningTasks ?? 0) ||
          (prev?.runningSubagents ?? 0) !== (next?.runningSubagents ?? 0) ||
          Boolean(prev?.activePrompt) !== Boolean(next?.activePrompt)
        ) {
          changedRuntimeIds.push(sid);
        }
      }
      sessionActivityStore.getState().replaceAll(pushed);
      for (const sid of changedRuntimeIds) {
        sessionActivityStore.getState().bumpRuntimeRevision(sid);
      }
      reconcileStaleStreaming(pushed);
    });

    return () => {
      unsubPush();
      unsubAgents();
    };
  }, []);

  useEffect(() => {
    staleStreamingMissesRef.current.clear();
    if (sessionIds.length === 0) {
      if (!pushActiveRef.current) {
        sessionActivityStore.getState().replaceAll({});
      }
      return;
    }

    const fetcher = inspector?.getSessionsActivity;
    if (!fetcher) return;

    let cancelled = false;
    let tickCount = 0;
    let inFlight = false;
    let reqSeq = 0;
    const isPushActive = () => pushActiveRef.current && hasHealthyPushConnection();

    const poll = async () => {
      if (inFlight || isPushActive()) return;
      // Poll every 4s when visible, and every 12s when hidden so background
      // task/subagent completions still trigger desktop notifications.
      if (typeof document !== 'undefined' && document.hidden && tickCount % 3 !== 0) {
        tickCount += 1;
        return;
      }
      tickCount += 1;
      inFlight = true;
      const mySeq = ++reqSeq;
      const startEpoch = sessionActivityStore.getState().epoch;
      try {
        const active = await fetcher(sessionIds);
        if (cancelled || mySeq !== reqSeq || isPushActive()) return;
        // Skip overwriting if a local runtime/kill mutation landed while this poll was in flight.
        if (sessionActivityStore.getState().epoch !== startEpoch) return;
        sessionActivityStore.getState().replaceAll(active);
        reconcileStaleStreaming(active);
      } catch {
        // Non-fatal
      } finally {
        if (mySeq === reqSeq) {
          inFlight = false;
        }
      }
    };

    void poll();
    const timer = window.setInterval(() => void poll(), 4000);
    return () => {
      cancelled = true;
      reqSeq += 1;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspector?.getSessionsActivity, idsKey]);
}
