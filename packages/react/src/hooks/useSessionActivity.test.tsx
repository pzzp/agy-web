import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { acpStore, emitHostActivityUpdate, sessionStore } from '@acp-components/core';
import type { SessionId, SessionMeta } from '@acp-components/core';
import {
  extractCurrentTurnToolCalls,
  mergeSessionTasks,
  sessionActivityStore,
  usePollSessionsActivity,
} from './useSessionActivity';
import type { HostSessionActivity, PlatformSessionInspector } from '../context/PlatformContext';

function seedSessions(ids: SessionId[]) {
  const sessions = new Map<SessionId, SessionMeta>();
  for (const id of ids) {
    sessions.set(id, { id, title: id, cwd: '/ws', agentId: 'a', loaded: true });
  }
  acpStore.setState({
    workspaces: new Map([['/ws', { cwd: '/ws', sessions, sessionListCursors: new Map() }]]),
    activeSessionId: ids[0] ?? null,
    pendingAuth: null,
    agents: new Map(),
  });
}

describe('useSessionActivity & sessionActivityStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionActivityStore.setState({ bySession: {}, epoch: 0, runtimeRevisions: {} });
    seedSessions([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('preserves pendingPermission badge when setSessionActivity omits pendingPermission', () => {
    sessionActivityStore.getState().replaceAll({
      s1: {
        runningTasks: 1,
        runningSubagents: 0,
        activePrompt: true,
        pendingPermission: true,
      },
    });

    // Simulate 3s /runtime poll that does not know about pendingPermission
    sessionActivityStore.getState().setSessionActivity('s1', {
      runningTasks: 0,
      runningSubagents: 0,
      activePrompt: false,
    });

    expect(sessionActivityStore.getState().bySession.s1).toEqual({
      runningTasks: 0,
      runningSubagents: 0,
      activePrompt: false,
      pendingPermission: true,
    });

    // Explicit pendingPermission: false clears the entry when inactive
    sessionActivityStore.getState().setSessionActivity('s1', {
      runningTasks: 0,
      runningSubagents: 0,
      activePrompt: false,
      pendingPermission: false,
    });
    expect(sessionActivityStore.getState().bySession.s1).toBeUndefined();
  });

  it('replaceAll uses structural equality against store state without detached lastSigRef desync', async () => {
    seedSessions(['s1']);
    const payload: Record<string, HostSessionActivity> = {
      s1: { runningTasks: 1, runningSubagents: 0, activePrompt: false },
    };
    const getSessionsActivity = vi.fn(async () => ({ ...payload }));
    const inspector = {
      getRuntime: vi.fn(),
      getSessionsActivity,
    } as unknown as PlatformSessionInspector;

    const { unmount } = renderHook(() => usePollSessionsActivity(inspector));

    // Initial poll populates s1
    await act(async () => {
      await Promise.resolve();
    });
    expect(sessionActivityStore.getState().bySession.s1?.runningTasks).toBe(1);

    // Local runtime update clears s1
    act(() => {
      sessionActivityStore.getState().setSessionActivity('s1', null);
    });
    expect(sessionActivityStore.getState().bySession.s1).toBeUndefined();

    // Next poll returns the SAME payload as the first poll — must restore s1 (no stale lastSigRef skip!)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(sessionActivityStore.getState().bySession.s1?.runningTasks).toBe(1);
    unmount();
  });

  it('clears bySession when sessionIds becomes empty and prevents overlapping polls', async () => {
    seedSessions(['s1']);
    let resolveFirst!: (val: Record<string, HostSessionActivity>) => void;
    const getSessionsActivity = vi.fn(
      () =>
        new Promise<Record<string, HostSessionActivity>>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const inspector = {
      getRuntime: vi.fn(),
      getSessionsActivity,
    } as unknown as PlatformSessionInspector;

    const { unmount } = renderHook(() => usePollSessionsActivity(inspector));
    expect(getSessionsActivity).toHaveBeenCalledTimes(1);

    // Advancing timer while first request is still in-flight must NOT start overlapping request
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(getSessionsActivity).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({
        s1: { runningTasks: 2, runningSubagents: 0, activePrompt: true },
      });
      await Promise.resolve();
    });
    expect(sessionActivityStore.getState().bySession.s1?.runningTasks).toBe(2);

    // Clearing all sessions clears stale activity entries
    act(() => {
      seedSessions([]);
    });
    expect(sessionActivityStore.getState().bySession).toEqual({});
    unmount();
  });

  it('does not bump epoch on idle no-op setSessionActivity calls so concurrent global polls are not discarded', async () => {
    seedSessions(['s1', 's2']);
    let resolvePoll!: (val: Record<string, HostSessionActivity>) => void;
    const getSessionsActivity = vi.fn(
      () =>
        new Promise<Record<string, HostSessionActivity>>((resolve) => {
          resolvePoll = resolve;
        }),
    );
    const inspector = {
      getRuntime: vi.fn(),
      getSessionsActivity,
    } as unknown as PlatformSessionInspector;

    const { unmount } = renderHook(() => usePollSessionsActivity(inspector));
    const epochBefore = sessionActivityStore.getState().epoch;

    // Idle no-op /runtime poll for an inactive session must NOT bump epoch
    act(() => {
      sessionActivityStore.getState().setSessionActivity('s1', {
        runningTasks: 0,
        runningSubagents: 0,
        activePrompt: false,
      });
    });
    expect(sessionActivityStore.getState().epoch).toBe(epochBefore);

    // Concurrent global poll completes and MUST be applied (not discarded by a bumped epoch)
    await act(async () => {
      resolvePoll({
        s2: { runningTasks: 1, runningSubagents: 0, activePrompt: true },
      });
      await Promise.resolve();
    });
    expect(sessionActivityStore.getState().bySession.s2).toEqual({
      runningTasks: 1,
      runningSubagents: 0,
      activePrompt: true,
    });

    // Explicit null clear on an absent session DOES still bump epoch
    const epochAfterPoll = sessionActivityStore.getState().epoch;
    act(() => {
      sessionActivityStore.getState().setSessionActivity('s1', null);
    });
    expect(sessionActivityStore.getState().epoch).toBe(epochAfterPoll + 1);

    unmount();
  });

  it('clears stale local sessionStore isStreaming after two consecutive idle host polls', async () => {
    seedSessions(['s-stale']);
    sessionStore.getState().ensureSession('s-stale');
    sessionStore.getState().setIsStreaming('s-stale', true);

    const getSessionsActivity = vi.fn(async () => ({}));
    const inspector = {
      getRuntime: vi.fn(),
      getSessionsActivity,
    } as unknown as PlatformSessionInspector;

    const { unmount } = renderHook(() => usePollSessionsActivity(inspector));

    // First idle poll should keep isStreaming intact to avoid transient races
    await act(async () => {
      await Promise.resolve();
    });
    expect(sessionStore.getState().sessions.get('s-stale')?.isStreaming).toBe(true);

    // Second consecutive idle poll reconciles the stale streaming flag to false
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(sessionStore.getState().sessions.get('s-stale')?.isStreaming).toBe(false);

    sessionStore.getState().removeSession('s-stale');
    unmount();
  });

  it('consumes push _acp/activity_update events, bumps runtimeRevisions on count changes, and suppresses redundant HTTP polls', async () => {
    seedSessions(['s1', 's2']);
    acpStore.getState().addAgent({
      id: 'a',
      name: 'Agent A',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
    const getSessionsActivity = vi.fn(async () => ({}));
    const inspector = {
      getRuntime: vi.fn(),
      getSessionsActivity,
    } as unknown as PlatformSessionInspector;

    const { unmount } = renderHook(() => usePollSessionsActivity(inspector));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getSessionsActivity).toHaveBeenCalledTimes(1);

    // Server pushes live activity over WS
    act(() => {
      emitHostActivityUpdate({
        s1: { runningTasks: 1, runningSubagents: 0, activePrompt: true },
      });
    });

    expect(sessionActivityStore.getState().bySession.s1).toEqual({
      runningTasks: 1,
      runningSubagents: 0,
      activePrompt: true,
    });
    expect(sessionActivityStore.getState().runtimeRevisions.s1).toBe(1);
    expect(sessionActivityStore.getState().runtimeRevisions.s2).toBeUndefined();

    // Advancing 12s while push is active must NOT fire redundant HTTP polls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12000);
    });
    expect(getSessionsActivity).toHaveBeenCalledTimes(1);

    // Task completion push immediately clears s1 and bumps runtimeRevisions again
    act(() => {
      emitHostActivityUpdate({});
    });
    expect(sessionActivityStore.getState().bySession.s1).toBeUndefined();
    expect(sessionActivityStore.getState().runtimeRevisions.s1).toBe(2);

    unmount();
  });

  it('keeps HTTP polling suppressed beyond 20s while WS agent stays connected, and resumes immediately on disconnect', async () => {
    seedSessions(['s1']);
    acpStore.getState().addAgent({
      id: 'a',
      name: 'Agent A',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
    const getSessionsActivity = vi.fn(async () => ({}));
    const inspector = {
      getRuntime: vi.fn(),
      getSessionsActivity,
    } as unknown as PlatformSessionInspector;

    const { unmount } = renderHook(() => usePollSessionsActivity(inspector));
    await act(async () => {
      await Promise.resolve();
    });
    expect(getSessionsActivity).toHaveBeenCalledTimes(1);

    // Bridge pushes initial snapshot on WS connect
    act(() => {
      emitHostActivityUpdate({});
    });

    // Steady state for 60s (> old 20s timeout) must NOT resume HTTP polling while connected
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(getSessionsActivity).toHaveBeenCalledTimes(1);

    // Agent disconnects -> polling must automatically resume
    act(() => {
      acpStore.getState().updateAgent('a', { status: 'disconnected' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(getSessionsActivity).toHaveBeenCalledTimes(2);

    unmount();
  });

  it('captures cold-start WS activity push before session/list completes and tracks the push source agent', async () => {
    acpStore.getState().addAgent({
      id: 'primary',
      name: 'Primary',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
    acpStore.getState().addAgent({
      id: 'secondary',
      name: 'Secondary',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
    const getSessionsActivity = vi.fn(async () => ({}));
    const inspector = {
      getRuntime: vi.fn(),
      getSessionsActivity,
    } as unknown as PlatformSessionInspector;

    // Mount BEFORE any sessions are listed (cold start)
    const { unmount } = renderHook(() => usePollSessionsActivity(inspector));

    // Initial WS snapshot arrives before session/list
    act(() => {
      emitHostActivityUpdate(
        { s1: { runningTasks: 1, runningSubagents: 0, activePrompt: true } },
        'primary',
      );
    });
    expect(sessionActivityStore.getState().bySession.s1?.runningTasks).toBe(1);

    // Now session/list populates workspaces -> HTTP poll must stay suppressed
    act(() => {
      acpStore.getState().setSessions(
        [{ sessionId: 's1', cwd: '/ws', title: 's1', updatedAt: null }],
        'primary',
        '/ws',
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(getSessionsActivity).not.toHaveBeenCalled();

    // Primary push source disconnects while secondary remains connected -> HTTP fallback resumes immediately
    act(() => {
      acpStore.getState().updateAgent('primary', { status: 'disconnected' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(getSessionsActivity).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('extractCurrentTurnToolCalls excludes unsettled tool calls from earlier historical turns', () => {
    const currentTurn = extractCurrentTurnToolCalls([
      {
        id: 'u1',
        role: 'user',
        timestamp: 1,
        parts: [{ type: 'content', content: [{ type: 'text', text: 'Turn 1' }] }],
      },
      {
        id: 'a1',
        role: 'agent',
        timestamp: 2,
        parts: [
          {
            type: 'tool_calls',
            toolCalls: [
              {
                toolCallId: 'call_old_ghost',
                name: 'run_command',
                kind: 'execute',
                title: 'Old crashed command',
                status: 'in_progress',
                content: [],
              },
            ],
          },
        ],
      },
      {
        id: 'u2',
        role: 'user',
        timestamp: 3,
        parts: [{ type: 'content', content: [{ type: 'text', text: 'Turn 2' }] }],
      },
      {
        id: 'a2',
        role: 'agent',
        timestamp: 4,
        parts: [
          {
            type: 'tool_calls',
            toolCalls: [
              {
                toolCallId: 'call_live_fg',
                name: 'run_command',
                kind: 'execute',
                title: 'Current foreground check',
                status: 'in_progress',
                content: [],
              },
            ],
          },
        ],
      },
    ]);

    expect(currentTurn.map((tc) => tc.toolCallId)).toEqual(['call_live_fg']);
    const merged = mergeSessionTasks(currentTurn, [], [
      { taskId: 'task-1', summary: 'Finished job', status: 'completed' },
    ]);
    expect(merged.map((t) => ({ id: t.id, status: t.status }))).toEqual([
      { id: 'call_live_fg', status: 'running' },
      { id: 'task-1', status: 'completed' },
    ]);
  });
});
