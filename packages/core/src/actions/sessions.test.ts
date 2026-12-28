import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  createSession,
  forkSession,
  branchSessionAtMessage,
  INITIAL_TAIL_ROUNDS,
  fetchHistoricalRounds,
  loadSession,
  loadTailSession,
  syncSession,
  syncOrLoadSession,
  getClientTabId,
  selectSession,
  closeSession,
  deleteSession,
  refreshSessions,
  loadMoreSessions,
  setSessionConfigOption,
  registerSessionBatcherFlusher,
  registerSessionUpdateResetHook,
} from './sessions';
import { acpStore } from '../store/acpStore';
import { sessionStore } from '../store/sessionStore';
import type {
  NewSessionResponse,
  LoadSessionResponse,
  ListSessionsResponse,
  SetSessionConfigOptionResponse,
  ForkSessionResponse,
  SessionInfo,
  SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable';

/**
 * Minimal fake AcpClient implementing only the methods `sessions.ts` calls.
 * Each method is a vi.fn so tests can assert call args + preset responses.
 */
function makeFakeClient(overrides: Partial<Record<string, ReturnType<typeof vi.fn>>> = {}) {
  return {
    newSession: vi.fn(),
    forkSession: vi.fn(),
    loadSession: vi.fn(),
    closeSession: vi.fn(),
    deleteSession: vi.fn(),
    listSessions: vi.fn(),
    setSessionConfigOption: vi.fn(),
    ...overrides,
  };
}

function resetStores(): void {
  acpStore.setState({
    agents: new Map(),
    workspaces: new Map(),
    activeSessionId: null,
    pendingAuth: null,
  });
  sessionStore.setState({ sessions: new Map() });
}

const CWD = '/proj';
const AGENT = 'agent-1';

beforeEach(() => {
  resetStores();
});

describe('createSession', () => {
  it('creates the session meta + store entry and applies configOptions', async () => {
    acpStore.getState().addWorkspace(CWD);
    const configOptions: SessionConfigOption[] = [
      { id: 'model', type: 'select', name: 'Model', options: [] } as unknown as SessionConfigOption,
    ];
    const res: NewSessionResponse = { sessionId: 's1', configOptions };
    const client = makeFakeClient({ newSession: vi.fn().mockResolvedValue(res) });

    const id = await createSession(client as never, AGENT, CWD);

    expect(id).toBe('s1');
    expect(client.newSession).toHaveBeenCalledWith(CWD);
    const acp = acpStore.getState();
    expect(acp.workspaces.get(CWD)!.sessions.get('s1')!).toMatchObject({ id: 's1', cwd: CWD, agentId: AGENT, loaded: true });
    const sess = sessionStore.getState().sessions.get('s1')!;
    expect(sess).toBeDefined();
    expect(sess.configOptions).toBe(configOptions);
  });

  it('works when configOptions is absent', async () => {
    acpStore.getState().addWorkspace(CWD);
    const res: NewSessionResponse = { sessionId: 's2', configOptions: null };
    const client = makeFakeClient({ newSession: vi.fn().mockResolvedValue(res) });
    await createSession(client as never, AGENT, CWD);
    expect(sessionStore.getState().sessions.get('s2')!.configOptions).toEqual([]);
  });

  it('stores commands supplied in a setup response', async () => {
    acpStore.getState().addWorkspace(CWD);
    const availableCommands = [{ type: 'command', name: 'help', description: 'Help' }];
    const client = makeFakeClient({ newSession: vi.fn().mockResolvedValue({ sessionId: 's-cmd', availableCommands }) });
    await createSession(client as never, AGENT, CWD);
    expect(sessionStore.getState().sessions.get('s-cmd')?.availableCommands).toEqual(availableCommands);
  });

  it('forwards _meta.antigravity.systemPrompt.append only when agent advertises support', async () => {
    acpStore.getState().addWorkspace(CWD);
    const supportedClient = {
      ...makeFakeClient({ newSession: vi.fn().mockResolvedValue({ sessionId: 's-meta' }) }),
      capabilities: {
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    };
    await createSession(supportedClient as never, AGENT, CWD, {
      systemPromptAppend: '  Use LaTeX and Mermaid.  ',
    });
    expect(supportedClient.newSession).toHaveBeenCalledWith(CWD, [], {
      antigravity: { systemPrompt: { append: 'Use LaTeX and Mermaid.' } },
    });

    const unsupportedClient = {
      ...makeFakeClient({ newSession: vi.fn().mockResolvedValue({ sessionId: 's-plain' }) }),
      capabilities: {},
    };
    await createSession(unsupportedClient as never, AGENT, CWD, {
      systemPromptAppend: 'Use LaTeX and Mermaid.',
    });
    expect(unsupportedClient.newSession).toHaveBeenCalledWith(CWD);
  });
});

describe('forkSession', () => {
  it('throws when the source session is not in any workspace', async () => {
    const client = makeFakeClient();
    await expect(forkSession(client as never, 'missing')).rejects.toThrow(/not found in any workspace/);
  });

  it('reuses the source session’s agentId and cwd', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 'src', cwd: CWD, agentId: AGENT, loaded: true });
    const res: ForkSessionResponse = { sessionId: 'fork-1' };
    const client = makeFakeClient({ forkSession: vi.fn().mockResolvedValue(res) });

    const id = await forkSession(client as never, 'src');

    expect(id).toBe('fork-1');
    expect(client.forkSession).toHaveBeenCalledWith('src', CWD);
    const forked = acpStore.getState().workspaces.get(CWD)!.sessions.get('fork-1')!;
    expect(forked).toMatchObject({ id: 'fork-1', cwd: CWD, agentId: AGENT, loaded: true });
  });

  it('derives fork title and loads replayed history when loadSession capability is present', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 'src', title: 'Main Thread', cwd: CWD, agentId: AGENT, loaded: true });
    const loadSessionSpy = vi.fn().mockResolvedValue({});
    const client = {
      ...makeFakeClient({
        forkSession: vi.fn().mockResolvedValue({ sessionId: 'fork-2' }),
        loadSession: loadSessionSpy,
      }),
      capabilities: { loadSession: true },
    };

    const id = await forkSession(client as never, 'src');

    expect(id).toBe('fork-2');
    expect(loadSessionSpy).toHaveBeenCalledWith('fork-2', CWD);
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.get('fork-2')?.title).toBe('Main Thread (fork)');
  });

  it('branchSessionAtMessage seeds context via systemPrompt.append and preserves messages up to cutoff', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 'src', title: 'Feature Work', cwd: CWD, agentId: AGENT, loaded: true });
    sessionStore.getState().ensureSession('src');
    sessionStore.getState().addMessage('src', { id: 'm1', role: 'user', timestamp: 1, parts: [{ type: 'content', content: [{ type: 'text', text: 'Turn 1' }] }] });
    sessionStore.getState().addMessage('src', { id: 'm2', role: 'agent', timestamp: 2, parts: [{ type: 'content', content: [{ type: 'text', text: 'Reply 1' }] }] });
    sessionStore.getState().addMessage('src', { id: 'm3', role: 'user', timestamp: 3, parts: [{ type: 'content', content: [{ type: 'text', text: 'Turn 2' }] }] });

    const newSessionSpy = vi.fn().mockResolvedValue({ sessionId: 'branch-1' });
    const client = makeFakeClient({ newSession: newSessionSpy });

    const id = await branchSessionAtMessage(client as never, 'src', 2, 'unwind', 2);

    expect(id).toBe('branch-1');
    expect(newSessionSpy).toHaveBeenCalledWith(
      CWD,
      [],
      expect.objectContaining({
        antigravity: expect.objectContaining({
          systemPrompt: expect.objectContaining({
            append: expect.stringContaining('Turn 1'),
          }),
        }),
      }),
    );
    const branchedMsgs = sessionStore.getState().sessions.get('branch-1')!.messages;
    expect(branchedMsgs).toHaveLength(3); // 2 kept messages + 1 notice
    expect(branchedMsgs[0].id).toBe('m1');
    expect(branchedMsgs[1].id).toBe('m2');
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.get('branch-1')?.title).toBe('Feature Work (unwind #2)');
  });
});

describe('loadSession', () => {
  it('resets the session store entry and applies configOptions + marks loaded', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().addMessage('s1', { id: 'm', role: 'user', parts: [], timestamp: 0 });

    const configOptions: SessionConfigOption[] = [];
    const res: LoadSessionResponse = { configOptions };
    const client = makeFakeClient({ loadSession: vi.fn().mockResolvedValue(res) });

    await loadSession(client as never, 's1', CWD);

    // The action calls the client with positional args; AcpClient wraps them
    // into the SDK request object internally.
    expect(client.loadSession).toHaveBeenCalledWith('s1', CWD);
    expect(sessionStore.getState().sessions.get('s1')!.messages).toEqual([]);
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.get('s1')!.loaded).toBe(true);
  });

  it('preserves queuedMessages across loadSession reload', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().addMessage('s1', { id: 'm', role: 'user', parts: [], timestamp: 0 });
    const queued = {
      id: 'q1',
      content: [{ type: 'text' as const, text: 'keep me', _meta: null, annotations: null }],
      queuedAt: 100,
    };
    sessionStore.getState().enqueueMessage('s1', queued);

    const client = makeFakeClient({ loadSession: vi.fn().mockResolvedValue({ configOptions: [] }) });
    await loadSession(client as never, 's1', CWD);

    const data = sessionStore.getState().sessions.get('s1')!;
    expect(data.messages).toEqual([]);
    expect(data.queuedMessages).toEqual([queued]);
    expect(data.isLoadingHistory).toBe(false);
  });

  it('failed loadSession does NOT shift queuedMessages', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');
    const queued = {
      id: 'q1',
      content: [{ type: 'text' as const, text: 'do not drop me', _meta: null, annotations: null }],
      queuedAt: 100,
    };
    sessionStore.getState().enqueueMessage('s1', queued);

    const promptSpy = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const client = {
      ...makeFakeClient({ loadSession: vi.fn().mockRejectedValue(new Error('network down')) }),
      prompt: promptSpy,
      status: 'connected' as const,
    };

    await expect(loadSession(client as never, 's1', CWD)).rejects.toThrow('network down');

    const data = sessionStore.getState().sessions.get('s1')!;
    expect(data.queuedMessages).toEqual([queued]);
    expect(data.isLoadingHistory).toBe(false);
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('flushes chunk batcher BEFORE flushing queued prompt on idle loadSession', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');
    const queued = {
      id: 'q1',
      content: [{ type: 'text' as const, text: 'queued follow-up', _meta: null, annotations: null }],
      queuedAt: 100,
    };
    sessionStore.getState().enqueueMessage('s1', queued);

    const callOrder: string[] = [];
    const cleanups: Array<() => void> = [];
    const promptSpy = vi.fn(async () => {
      callOrder.push('prompt');
      return { stopReason: 'end_turn' };
    });
    const client = {
      ...makeFakeClient({
        loadSession: vi.fn(async () => {
          // Simulate a buffered 16ms chunk registered during replay
          cleanups.push(registerSessionBatcherFlusher('s1', () => {
            callOrder.push('batcher-flush');
            sessionStore.getState().appendContent('s1', 'replayed-1', 'agent', {
              type: 'text',
              text: 'replayed history',
              _meta: null,
              annotations: null,
            });
          }));
          return { configOptions: [] };
        }),
      }),
      prompt: promptSpy,
      status: 'connected' as const,
    };

    try {
      await loadSession(client as never, 's1', CWD);
    } finally {
      for (const fn of cleanups) fn();
    }

    expect(callOrder).toEqual(['batcher-flush', 'prompt']);
    expect(promptSpy).toHaveBeenCalledTimes(1);
    const msgs = sessionStore.getState().sessions.get('s1')!.messages;
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('agent');
    expect(msgs[0].id).toBe('replayed-1');
    expect(msgs[1].role).toBe('user');
    expect(sessionStore.getState().sessions.get('s1')!.queuedMessages).toEqual([]);
  });

  it('does not flush queued prompt when loadSession reports acpActivePrompt=true', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');
    const queued = {
      id: 'q1',
      content: [{ type: 'text' as const, text: 'wait for turn end', _meta: null, annotations: null }],
      queuedAt: 100,
    };
    sessionStore.getState().enqueueMessage('s1', queued);

    const promptSpy = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const client = {
      ...makeFakeClient({
        loadSession: vi.fn().mockResolvedValue({ configOptions: [], _meta: { acpActivePrompt: true } }),
      }),
      prompt: promptSpy,
      status: 'connected' as const,
    };

    await loadSession(client as never, 's1', CWD);
    expect(sessionStore.getState().sessions.get('s1')!.isStreaming).toBe(true);
    expect(sessionStore.getState().sessions.get('s1')!.queuedMessages).toEqual([queued]);
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent loadSession calls for the same client without wiping mid-stream messages or tool calls', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');

    let resolveLoad!: (v: LoadSessionResponse) => void;
    const loadMock = vi.fn(
      () =>
        new Promise<LoadSessionResponse>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const client = makeFakeClient({ loadSession: loadMock });

    // Caller #1 (e.g. SessionPanes auto-loader) starts loading
    const p1 = loadSession(client as never, 's1', CWD);

    // Mid-stream replay arrives: user message + tool call + agent text
    sessionStore.getState().appendContent('s1', 'u1', 'user', {
      type: 'text',
      text: 'user question',
      _meta: null,
      annotations: null,
    });
    sessionStore.getState().upsertToolCall('s1', {
      toolCallId: 'tc-1',
      title: 'Read file',
      kind: 'read',
      status: 'completed',
      content: [],
    });
    sessionStore.getState().appendContent('s1', 'a1', 'agent', {
      type: 'text',
      text: 'agent answer',
      _meta: null,
      annotations: null,
    });

    // Caller #2 (e.g. attemptInPlaceReconnect) calls loadSession concurrently on the SAME client
    const p2 = loadSession(client as never, 's1', CWD);

    // Must share ONE RPC and MUST NOT wipe mid-stream messages or tool calls
    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().sessions.get('s1')!.messages).toHaveLength(3);
    expect(sessionStore.getState().sessions.get('s1')!.pendingToolCalls.has('tc-1')).toBe(true);

    resolveLoad({ configOptions: [] });
    await Promise.all([p1, p2]);

    const finalSession = sessionStore.getState().sessions.get('s1')!;
    expect(finalSession.isLoadingHistory).toBe(false);
    expect(finalSession.messages).toHaveLength(3);
    expect(finalSession.pendingToolCalls.has('tc-1')).toBe(true);
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.get('s1')!.loaded).toBe(true);
  });

  it('prevents a superseded loadSession on an old client from clearing isLoadingHistory of a newer client load', async () => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');

    let rejectOld!: (err: Error) => void;
    let resolveNew!: (v: LoadSessionResponse) => void;
    const oldClient = makeFakeClient({
      loadSession: vi.fn(
        () =>
          new Promise<LoadSessionResponse>((_resolve, reject) => {
            rejectOld = reject;
          }),
      ),
    });
    const newClient = makeFakeClient({
      loadSession: vi.fn(
        () =>
          new Promise<LoadSessionResponse>((resolve) => {
            resolveNew = resolve;
          }),
      ),
    });

    const resetSpy = vi.fn();
    const unsubReset = registerSessionUpdateResetHook(resetSpy);
    try {
      const pOld = loadSession(oldClient as never, 's1', CWD);
      const pNew = loadSession(newClient as never, 's1', CWD);

      expect(resetSpy).toHaveBeenCalledTimes(2);
      expect(sessionStore.getState().sessions.get('s1')!.isLoadingHistory).toBe(true);

      // Old client's load fails after newClient already took over
      rejectOld(new Error('old socket closed'));
      await expect(pOld).rejects.toThrow('old socket closed');

      // New client's load is STILL in progress -> isLoadingHistory MUST stay true!
      expect(sessionStore.getState().sessions.get('s1')!.isLoadingHistory).toBe(true);

      // New client replays messages and completes
      sessionStore.getState().appendContent('s1', 'u-new', 'user', {
        type: 'text',
        text: 'hello',
        _meta: null,
        annotations: null,
      });
      sessionStore.getState().appendContent('s1', 'a-new', 'agent', {
        type: 'text',
        text: 'world',
        _meta: null,
        annotations: null,
      });
      resolveNew({ configOptions: [] });
      await pNew;

      expect(sessionStore.getState().sessions.get('s1')!.isLoadingHistory).toBe(false);
      expect(sessionStore.getState().sessions.get('s1')!.messages).toHaveLength(2);
    } finally {
      unsubReset();
    }
  });
});

describe('selectSession', () => {
  beforeEach(() => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: true });
  });

  it('only sets active when the session is already loaded (no load call)', async () => {
    const client = makeFakeClient({ loadSession: vi.fn() });
    await selectSession(client as never, 's1');
    expect(acpStore.getState().activeSessionId).toBe('s1');
    expect(client.loadSession).not.toHaveBeenCalled();
  });

  it('loads the session when not yet loaded', async () => {
    acpStore.getState().updateSession('s1', { loaded: false });
    const client = makeFakeClient({
      loadSession: vi.fn().mockResolvedValue({ configOptions: null } as LoadSessionResponse),
    });
    await selectSession(client as never, 's1');
    expect(acpStore.getState().activeSessionId).toBe('s1');
    expect(client.loadSession).toHaveBeenCalled();
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.get('s1')!.loaded).toBe(true);
  });

  it('is a no-op when the session is not in any workspace', async () => {
    const client = makeFakeClient({ loadSession: vi.fn() });
    await selectSession(client as never, 'missing');
    expect(acpStore.getState().activeSessionId).toBeNull();
    expect(client.loadSession).not.toHaveBeenCalled();
  });

  it('swallows loadSession failures (agent may not support it)', async () => {
    acpStore.getState().updateSession('s1', { loaded: false });
    const client = makeFakeClient({ loadSession: vi.fn().mockRejectedValue(new Error('nope')) });
    await selectSession(client as never, 's1');
    // Still became active.
    expect(acpStore.getState().activeSessionId).toBe('s1');
  });

  it('triggers incremental sync when switching back to an already-loaded session on an incrementalSync bridge', async () => {
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().addMessage('s1', {
      id: 'm-prev',
      role: 'agent',
      timestamp: 100,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'before switch' }] }],
    });
    sessionStore.getState().setSyncCursor('s1', {
      epoch: 'epoch-1',
      generation: 1,
      seq: 5,
      clientId: 'tab-1',
    });
    const extMethod = vi.fn().mockResolvedValue({
      ok: true,
      epoch: 'epoch-1',
      generation: 1,
      seq: 8,
      replayedCount: 3,
      activePrompt: false,
    });
    const client = {
      ...makeFakeClient({ loadSession: vi.fn() }),
      initialization: { _meta: { acpBridge: { epoch: 'epoch-1', incrementalSync: true } } },
      extMethod,
    };

    await selectSession(client as never, 's1');
    expect(acpStore.getState().activeSessionId).toBe('s1');
    expect(extMethod).toHaveBeenCalledWith('_acp/session/sync', {
      sessionId: 's1',
      epoch: 'epoch-1',
      generation: 1,
      afterSeq: 5,
      clientId: getClientTabId(),
    });
    expect(client.loadSession).not.toHaveBeenCalled();
    expect(sessionStore.getState().sessions.get('s1')?.syncCursor?.seq).toBe(8);
  });
});

describe('closeSession / deleteSession', () => {
  beforeEach(() => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: true });
    sessionStore.getState().ensureSession('s1');
  });

  it('closeSession calls the agent and removes from both stores', async () => {
    const client = makeFakeClient({ closeSession: vi.fn().mockResolvedValue({}) });
    await closeSession(client as never, 's1');
    expect(client.closeSession).toHaveBeenCalledWith('s1');
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.has('s1')).toBe(false);
    expect(sessionStore.getState().sessions.has('s1')).toBe(false);
  });

  it('deleteSession calls the agent and removes from both stores', async () => {
    const client = makeFakeClient({ deleteSession: vi.fn().mockResolvedValue({}) });
    await deleteSession(client as never, 's1');
    expect(client.deleteSession).toHaveBeenCalledWith('s1');
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.has('s1')).toBe(false);
    expect(sessionStore.getState().sessions.has('s1')).toBe(false);
  });
});

describe('refreshSessions / loadMoreSessions', () => {
  beforeEach(() => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addAgent({ id: AGENT, name: AGENT, status: 'connected', agentInfo: null, capabilities: null, authMethods: [] });
  });

  it('refreshSessions replaces that agent’s sessions and stores a next cursor', async () => {
    const sessions: SessionInfo[] = [{ sessionId: 's1', cwd: CWD, title: null, updatedAt: null }];
    const res: ListSessionsResponse = { sessions, nextCursor: 'cursor-1' };
    const client = makeFakeClient({ listSessions: vi.fn().mockResolvedValue(res) });

    await refreshSessions(client as never, AGENT, CWD);

    expect(client.listSessions).toHaveBeenCalledWith(undefined, CWD);
    const ws = acpStore.getState().workspaces.get(CWD)!;
    expect([...ws.sessions.keys()]).toEqual(['s1']);
    expect(ws.sessionListCursors.get(AGENT)).toBe('cursor-1');
  });

  it('loadMoreSessions appends sessions and advances / clears the cursor', async () => {
    const res1: ListSessionsResponse = { sessions: [{ sessionId: 's1', cwd: CWD, title: null, updatedAt: null }], nextCursor: 'cursor-2' };
    const res2: ListSessionsResponse = { sessions: [{ sessionId: 's2', cwd: CWD, title: null, updatedAt: null }], nextCursor: null };
    const client = makeFakeClient({
      listSessions: vi.fn().mockResolvedValueOnce(res1).mockResolvedValueOnce(res2),
    });

    await loadMoreSessions(client as never, AGENT, CWD, 'cursor-1');
    expect(client.listSessions).toHaveBeenLastCalledWith('cursor-1', CWD);
    expect([...acpStore.getState().workspaces.get(CWD)!.sessions.keys()]).toEqual(['s1']);

    await loadMoreSessions(client as never, AGENT, CWD, 'cursor-2');
    expect([...acpStore.getState().workspaces.get(CWD)!.sessions.keys()]).toEqual(['s1', 's2']);
    expect(acpStore.getState().workspaces.get(CWD)!.sessionListCursors.has(AGENT)).toBe(false);
  });

  it('refreshes away a stale cursor when the agent returns no sessions or next page', async () => {
    acpStore.getState().appendSessions([{ sessionId: 'old', cwd: CWD }], AGENT, CWD, 'stale');
    const client = makeFakeClient({ listSessions: vi.fn().mockResolvedValue({ sessions: [] }) });
    await refreshSessions(client as never, AGENT, CWD);
    const workspace = acpStore.getState().workspaces.get(CWD)!;
    expect(workspace.sessions.size).toBe(0);
    expect(workspace.sessionListCursors.size).toBe(0);
  });

  it('passes an empty next cursor unchanged and clears it on an empty final page', async () => {
    const client = makeFakeClient({ listSessions: vi.fn()
      .mockResolvedValueOnce({ sessions: [{ sessionId: 'first', cwd: CWD }], nextCursor: '' })
      .mockResolvedValueOnce({ sessions: [], nextCursor: null }) });
    await refreshSessions(client as never, AGENT, CWD);
    expect(acpStore.getState().workspaces.get(CWD)!.sessionListCursors.get(AGENT)).toBe('');
    await loadMoreSessions(client as never, AGENT, CWD, '');
    expect(client.listSessions).toHaveBeenLastCalledWith('', CWD);
    expect(acpStore.getState().workspaces.get(CWD)!.sessionListCursors.size).toBe(0);
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.size).toBe(1);
  });
});

describe('setSessionConfigOption', () => {
  beforeEach(() => {
    sessionStore.getState().ensureSession('s1');
  });

  it('applies the returned configOptions on success', async () => {
    const next: SessionConfigOption[] = [
      { id: 'model', type: 'select', name: 'Model', options: [] } as unknown as SessionConfigOption,
    ];
    const client = makeFakeClient({
      setSessionConfigOption: vi.fn().mockResolvedValue({ configOptions: next } as SetSessionConfigOptionResponse),
    });
    await setSessionConfigOption(client as never, 's1', 'model', 'gpt-4');
    expect(sessionStore.getState().sessions.get('s1')!.configOptions).toBe(next);
  });

  it('rolls back to the previous configOptions on failure', async () => {
    const prev: SessionConfigOption[] = [
      { id: 'model', type: 'select', name: 'Model', options: [] } as unknown as SessionConfigOption,
    ];
    sessionStore.getState().setConfigOptions('s1', prev);
    const client = makeFakeClient({
      setSessionConfigOption: vi.fn().mockRejectedValue(new Error('rejected')),
    });
    await setSessionConfigOption(client as never, 's1', 'model', 'bad');
    expect(sessionStore.getState().sessions.get('s1')!.configOptions).toBe(prev);
  });

  it('does not overwrite existing agent default configOptions or other sessions', async () => {
    const agentDefault: SessionConfigOption[] = [
      { id: 'model', type: 'select', name: 'Model', currentValue: 'gemini-4-neon', options: [] } as unknown as SessionConfigOption,
    ];
    const switched: SessionConfigOption[] = [
      { id: 'model', type: 'select', name: 'Model', currentValue: 'gemini-4-carbon', options: [] } as unknown as SessionConfigOption,
    ];
    acpStore.getState().addAgent({ id: AGENT, name: 'Agy' } as never);
    acpStore.getState().updateAgent(AGENT, { configOptions: agentDefault });
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: true });
    acpStore.getState().addSession({ id: 's2', cwd: CWD, agentId: AGENT, loaded: true });
    sessionStore.getState().ensureSession('s2');
    sessionStore.getState().setConfigOptions('s2', agentDefault);

    const client = makeFakeClient({
      setSessionConfigOption: vi.fn().mockResolvedValue({ configOptions: switched } as SetSessionConfigOptionResponse),
    });
    await setSessionConfigOption(client as never, 's1', 'model', 'gemini-4-carbon');

    expect(sessionStore.getState().sessions.get('s1')!.configOptions).toBe(switched);
    expect(sessionStore.getState().sessions.get('s2')!.configOptions).toBe(agentDefault);
    expect(acpStore.getState().agents.get(AGENT)!.configOptions).toBe(agentDefault);
  });
});

describe('syncSession / syncOrLoadSession', () => {
  beforeEach(() => {
    acpStore.getState().addWorkspace(CWD);
    acpStore.getState().addSession({ id: 's1', cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().addMessage('s1', {
      id: 'm1',
      role: 'agent',
      timestamp: 100,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'existing history' }] }],
    });
    sessionStore.getState().setSyncCursor('s1', {
      epoch: 'epoch-a',
      generation: 1,
      seq: 10,
      clientId: 'tab-1',
    });
  });

  it('replays incrementally without resetting messages or showing loading spinner on hit', async () => {
    const extMethod = vi.fn().mockResolvedValue({
      ok: true,
      epoch: 'epoch-a',
      generation: 1,
      seq: 14,
      replayedCount: 4,
      activePrompt: true,
      configOptions: [{ id: 'model', type: 'select', name: 'Model', currentValue: 'a', options: [] }],
    });
    const client = {
      ...makeFakeClient(),
      initialization: { _meta: { acpBridge: { epoch: 'epoch-a', incrementalSync: true } } },
      extMethod,
    };

    const mode = await syncOrLoadSession(client as never, 's1', CWD);

    expect(mode).toBe('incremental');
    expect(extMethod).toHaveBeenCalledWith('_acp/session/sync', {
      sessionId: 's1',
      epoch: 'epoch-a',
      generation: 1,
      afterSeq: 10,
      clientId: getClientTabId(),
    });
    expect(client.loadSession).not.toHaveBeenCalled();

    const sess = sessionStore.getState().sessions.get('s1')!;
    expect(sess.messages).toHaveLength(1);
    expect(sess.messages[0].id).toBe('m1');
    expect(sess.isLoadingHistory).toBe(false);
    expect(sess.isSyncing).toBe(false);
    expect(sess.isStreaming).toBe(true);
    expect(sess.syncCursor).toEqual({
      epoch: 'epoch-a',
      generation: 1,
      seq: 14,
      clientId: getClientTabId(),
    });
    expect(acpStore.getState().workspaces.get(CWD)!.sessions.get('s1')!.loaded).toBe(true);
  });

  it('falls back to full loadSession when bridge rejects sync (e.g. epoch mismatch)', async () => {
    const extMethod = vi.fn().mockResolvedValue({ ok: false, reason: 'epoch_mismatch' });
    const loadSessionSpy = vi.fn().mockResolvedValue({
      configOptions: [],
      _meta: { acpSync: { epoch: 'epoch-b', generation: 1, seq: 20 } },
    });
    const client = {
      ...makeFakeClient({ loadSession: loadSessionSpy }),
      initialization: { _meta: { acpBridge: { epoch: 'epoch-b', incrementalSync: true } } },
      extMethod,
    };

    const mode = await syncOrLoadSession(client as never, 's1', CWD);

    expect(mode).toBe('full');
    expect(extMethod).toHaveBeenCalledTimes(1);
    expect(loadSessionSpy).toHaveBeenCalledWith('s1', CWD);
    expect(sessionStore.getState().sessions.get('s1')!.syncCursor).toMatchObject({
      epoch: 'epoch-b',
      generation: 1,
      seq: 20,
    });
  });

  it('skips _acp/session/sync entirely on legacy bridges lacking incrementalSync capability', async () => {
    const extMethod = vi.fn();
    const loadSessionSpy = vi.fn().mockResolvedValue({ configOptions: [] });
    const client = {
      ...makeFakeClient({ loadSession: loadSessionSpy }),
      initialization: { _meta: {} },
      extMethod,
    };

    expect(await syncSession(client as never, 's1')).toBe(false);
    expect(extMethod).not.toHaveBeenCalled();

    const mode = await syncOrLoadSession(client as never, 's1', CWD);
    expect(mode).toBe('full');
    expect(loadSessionSpy).toHaveBeenCalledWith('s1', CWD);
  });

  it('refuses incremental sync and falls back to full loadSession when local messages are empty', async () => {
    const emptySid = 's-empty-cursor';
    acpStore.getState().addSession({ id: emptySid, cwd: CWD, agentId: AGENT, loaded: false });
    sessionStore.getState().ensureSession(emptySid);
    sessionStore.getState().setSyncCursor(emptySid, {
      epoch: 'epoch-a',
      generation: 1,
      seq: 42,
      clientId: 'tab-1',
    });

    const extMethod = vi.fn().mockResolvedValue({
      ok: true,
      epoch: 'epoch-a',
      generation: 1,
      seq: 42,
      replayedCount: 0,
      activePrompt: true,
    });
    const loadSessionSpy = vi.fn().mockResolvedValue({
      configOptions: [],
      _meta: { acpSync: { epoch: 'epoch-a', generation: 1, seq: 42 }, acpActivePrompt: true },
    });
    const client = {
      ...makeFakeClient({ loadSession: loadSessionSpy }),
      initialization: { _meta: { acpBridge: { epoch: 'epoch-a', incrementalSync: true } } },
      extMethod,
    };

    expect(await syncSession(client as never, emptySid)).toBe(false);
    expect(extMethod).not.toHaveBeenCalled();

    const mode = await syncOrLoadSession(client as never, emptySid, CWD);
    expect(mode).toBe('full');
    expect(loadSessionSpy).toHaveBeenCalledWith(emptySid, CWD);
  });

  it('refreshes existing session configOptions when syncSession returns updated server options', async () => {
    const initialOpts: SessionConfigOption[] = [
      { id: 'model', type: 'select', name: 'Model', currentValue: 'gemini-4-neon', options: [] } as unknown as SessionConfigOption,
    ];
    const updatedOpts: SessionConfigOption[] = [
      { id: 'model', type: 'select', name: 'Model', currentValue: 'gemini-4-carbon', options: [] } as unknown as SessionConfigOption,
    ];
    sessionStore.getState().setConfigOptions('s1', initialOpts);

    const extMethod = vi.fn().mockResolvedValue({
      ok: true,
      epoch: 'epoch-a',
      generation: 1,
      seq: 12,
      replayedCount: 0,
      activePrompt: false,
      configOptions: updatedOpts,
    });
    const client = {
      ...makeFakeClient(),
      initialization: { _meta: { acpBridge: { epoch: 'epoch-a', incrementalSync: true } } },
      extMethod,
    };

    expect(await syncSession(client as never, 's1')).toBe(true);
    expect(sessionStore.getState().sessions.get('s1')!.configOptions).toEqual(updatedOpts);
  });
});

describe('windowed history (loadTailSession / fetchHistoricalRounds)', () => {
  const AGENT = 'agent-win';
  const CWD = '/workspace/win';

  beforeEach(() => {
    acpStore.setState({ workspaces: new Map(), agents: new Map(), activeSessionId: null });
    sessionStore.setState({ sessions: new Map() });
  });

  it('routes syncOrLoadSession to loadTailSession when bridge advertises windowedHistory', async () => {
    const sid = 's-win-1';
    acpStore.getState().addSession({ id: sid, cwd: CWD, agentId: AGENT, loaded: false });

    const turnIndex = [
      { index: 0, userPreview: 'Turn 0', agentPreview: 'Reply 0' },
      { index: 1, userPreview: 'Turn 1', agentPreview: 'Reply 1' },
      { index: 2, userPreview: 'Turn 2', agentPreview: 'Reply 2' },
      { index: 3, userPreview: 'Turn 3', agentPreview: 'Reply 3' },
      { index: 4, userPreview: 'Turn 4', agentPreview: 'Reply 4' },
      { index: 5, userPreview: 'Turn 5', agentPreview: 'Reply 5' },
    ];
    const extMethod = vi.fn().mockImplementation(async (method: string) => {
      if (method === '_acp/session/load_tail') {
        sessionStore.getState().addMessage(sid, {
          id: 'tail-u2',
          role: 'user',
          parts: [{ type: 'content', content: [{ type: 'text', text: 'Turn 2' }] }],
          timestamp: 100,
        });
        return {
          ok: true,
          epoch: 'epoch-w1',
          generation: 1,
          seq: 12,
          totalRounds: 6,
          loadedFromRound: 2,
          turnIndex,
          activePrompt: false,
          configOptions: [],
        };
      }
      return { ok: false };
    });
    const loadSessionSpy = vi.fn();
    const client = {
      ...makeFakeClient({ loadSession: loadSessionSpy }),
      initialization: {
        _meta: { acpBridge: { epoch: 'epoch-w1', incrementalSync: true, windowedHistory: true } },
      },
      extMethod,
    };

    const mode = await syncOrLoadSession(client as never, sid, CWD);

    expect(mode).toBe('tail');
    expect(loadSessionSpy).not.toHaveBeenCalled();
    expect(extMethod).toHaveBeenCalledWith('_acp/session/load_tail', {
      sessionId: sid,
      cwd: CWD,
      tailRounds: INITIAL_TAIL_ROUNDS,
    });
    const data = sessionStore.getState().sessions.get(sid)!;
    expect(data.loadedFromRound).toBe(2);
    expect(data.turnIndex).toEqual(turnIndex);
    expect(data.syncCursor).toMatchObject({ epoch: 'epoch-w1', generation: 1, seq: 12 });
    expect(data.isLoadingHistory).toBe(false);
  });

  it('fetches historical rounds and prepends them monotonically without duplicates', async () => {
    const sid = 's-win-2';
    acpStore.getState().addSession({ id: sid, cwd: CWD, agentId: AGENT, loaded: true });
    sessionStore.getState().ensureSession(sid);
    sessionStore.getState().setWindowedHistoryMeta(sid, {
      turnIndex: [
        { index: 0, userPreview: 'Q0', agentPreview: 'A0' },
        { index: 1, userPreview: 'Q1', agentPreview: 'A1' },
        { index: 2, userPreview: 'Q2', agentPreview: 'A2' },
      ],
      loadedFromRound: 2,
    });
    sessionStore.getState().addMessage(sid, {
      id: 'tail-m2',
      role: 'user',
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Q2' }] }],
      timestamp: 300,
    });

    const extMethod = vi.fn().mockResolvedValue({
      ok: true,
      totalRounds: 3,
      rounds: [
        {
          index: 0,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q0' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A0' } },
          ],
        },
        {
          index: 1,
          updates: [
            { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Q1' } },
            { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A1' } },
          ],
        },
      ],
    });
    const client = {
      ...makeFakeClient(),
      initialization: {
        _meta: { acpBridge: { epoch: 'epoch-w2', incrementalSync: true, windowedHistory: true } },
      },
      extMethod,
    };

    const fetched = await fetchHistoricalRounds(client as never, sid, [1, 0, 1]);
    expect(extMethod).toHaveBeenCalledWith('_acp/session/get_rounds', {
      sessionId: sid,
      indices: [0, 1],
    });
    expect(fetched.size).toBe(2);
    expect(fetched.get(0)?.every((m) => m.roundIndex === 0)).toBe(true);
    expect(fetched.get(1)?.every((m) => m.roundIndex === 1)).toBe(true);

    const prependMsgs = [...(fetched.get(0) ?? []), ...(fetched.get(1) ?? [])];
    sessionStore.getState().prependHistoricalMessages(sid, prependMsgs, 0);

    const data = sessionStore.getState().sessions.get(sid)!;
    expect(data.loadedFromRound).toBe(0);
    expect(data.messages).toHaveLength(5);
    expect(data.messages[0].role).toBe('user');
    expect(data.messages[4].id).toBe('tail-m2');

    // Monotonic guard: attempting to prepend with newLoadedFromRound >= current is a no-op
    sessionStore.getState().prependHistoricalMessages(sid, prependMsgs, 0);
    expect(sessionStore.getState().sessions.get(sid)!.messages).toHaveLength(5);
  });

  it('falls back cleanly to loadSession when loadTailSession returns ok: false', async () => {
    const sid = 's-win-fallback';
    acpStore.getState().addSession({ id: sid, cwd: CWD, agentId: AGENT, loaded: false });

    const extMethod = vi.fn().mockResolvedValue({ ok: false, reason: 'unsupported' });
    const loadSessionSpy = vi.fn().mockResolvedValue({ configOptions: [] });
    const client = {
      ...makeFakeClient({ loadSession: loadSessionSpy }),
      initialization: {
        _meta: { acpBridge: { epoch: 'epoch-w3', incrementalSync: true, windowedHistory: true } },
      },
      extMethod,
    };

    expect(await loadTailSession(client as never, sid, CWD)).toBe(false);
    const mode = await syncOrLoadSession(client as never, sid, CWD);
    expect(mode).toBe('full');
    expect(loadSessionSpy).toHaveBeenCalledWith(sid, CWD);
  });

  it('drains in-flight same-client loadTailSession before resetting and issuing full loadSession', async () => {
    const sid = 's-win-drain';
    acpStore.getState().addSession({ id: sid, cwd: CWD, agentId: AGENT, loaded: false });

    let resolveTail!: (val: Record<string, unknown>) => void;
    const extMethod = vi.fn().mockImplementation(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveTail = resolve;
        }),
    );
    const loadSessionSpy = vi.fn().mockImplementation(async () => {
      sessionStore.getState().addMessage(sid, {
        id: 'full-m0',
        role: 'user',
        parts: [{ type: 'content', content: [{ type: 'text', text: 'Full 0' }] }],
        timestamp: 1,
      });
      return { configOptions: [] };
    });
    const client = {
      ...makeFakeClient({ loadSession: loadSessionSpy }),
      initialization: {
        _meta: { acpBridge: { epoch: 'epoch-w4', incrementalSync: true, windowedHistory: true } },
      },
      extMethod,
    };

    const tailPromise = loadTailSession(client as never, sid, CWD);
    const fullPromise = loadSession(client as never, sid, CWD);

    // Full load must wait until same-client tail load settles before issuing session/load
    await Promise.resolve();
    expect(loadSessionSpy).not.toHaveBeenCalled();

    // Tail notifications arrive and tail RPC settles
    sessionStore.getState().addMessage(sid, {
      id: 'tail-m5',
      role: 'user',
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Tail 5' }] }],
      timestamp: 5,
    });
    resolveTail({
      ok: true,
      epoch: 'epoch-w4',
      generation: 1,
      seq: 5,
      totalRounds: 6,
      loadedFromRound: 5,
      turnIndex: [],
      activePrompt: false,
      configOptions: [],
    });

    await Promise.all([tailPromise, fullPromise]);
    expect(loadSessionSpy).toHaveBeenCalledTimes(1);
    // Final transcript must contain ONLY the full replay (no stale tail duplicate)
    expect(sessionStore.getState().sessions.get(sid)!.messages.map((m) => m.id)).toEqual([
      'full-m0',
    ]);
  });
});
