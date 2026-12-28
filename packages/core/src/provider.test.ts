import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mock AcpClient so we can drive `createAcpProvider` without a real transport.
//
// The mock's constructor pushes every created instance into the module-level
// `captured` array. Tests read `captured[0]` to emit fake SessionNotifications
// through the registered `onSessionUpdate` handler, then advance fake timers to
// exercise the 16ms chunk-batching window.
// ---------------------------------------------------------------------------

export type SessionUpdateHandler = (n: any) => void;
export type StatusHandler = (s: any) => void;
export type CloseHandler = () => void;

export interface CapturedClient {
  onSessionUpdateHandlers: Set<SessionUpdateHandler>;
  onStatusChangeHandlers: Set<StatusHandler>;
  closeHandlers: Set<CloseHandler>;
  connect: ReturnType<typeof vi.fn>;
  initialize: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  listSessions: ReturnType<typeof vi.fn>;
  setPermissionHandler: ReturnType<typeof vi.fn>;
  setStdioTransportFactory: ReturnType<typeof vi.fn>;
  /** The permission handler the provider installed (drives fake requests). */
  permissionHandler: ((req: any, signal?: AbortSignal) => Promise<any>) | null;
  agentInfo: any;
  capabilities: any;
}

export const captured: CapturedClient[] = [];

vi.mock('./client/AcpClient', () => {
  class FakeAcpClient {
    onSessionUpdateHandlers = new Set<SessionUpdateHandler>();
    onStatusChangeHandlers = new Set<StatusHandler>();
    closeHandlers = new Set<CloseHandler>();
    agentInfo = { name: 'fake-agent', version: '1.0.0' };
    capabilities = { sessionCapabilities: { list: true } };
    // Captured view is written here in the constructor; `setPermissionHandler`
    // keeps its `permissionHandler` field in sync so tests read the live handler.
    private view: CapturedClient | null = null;

    connect = vi.fn(async () => {});
    initialize = vi.fn(async () => ({
      protocolVersion: 1,
      agentInfo: this.agentInfo,
      agentCapabilities: this.capabilities,
      authMethods: [],
    }));
    listSessions = vi.fn(async () => ({ sessions: [], nextCursor: null }));
    disconnect = vi.fn();
    setPermissionHandler = vi.fn((handler: (req: any) => Promise<any>) => {
      if (this.view) this.view.permissionHandler = handler;
    });
    // The provider injects a host stdio transport factory before connecting;
    // tests don't drive a real transport, so a no-op satisfies the interface.
    setStdioTransportFactory = vi.fn();

    onSessionUpdate(handler: SessionUpdateHandler) {
      this.onSessionUpdateHandlers.add(handler);
      return () => this.onSessionUpdateHandlers.delete(handler);
    }
    onSessionEvent(handler: (event: any) => void) {
      const translate = (notification: any) => handler({
        sessionId: notification.sessionId,
        update: notification.protocolVersion === 2 ? normalizeV2Update(notification.update) : normalizeV1Update(notification.update),
        raw: { protocolVersion: notification.protocolVersion ?? 1, value: notification },
      });
      this.onSessionUpdateHandlers.add(translate);
      return () => this.onSessionUpdateHandlers.delete(translate);
    }
    onStatusChange(handler: StatusHandler) {
      this.onStatusChangeHandlers.add(handler);
      return () => this.onStatusChangeHandlers.delete(handler);
    }
    onClose(handler: CloseHandler) {
      this.closeHandlers.add(handler);
      return () => this.closeHandlers.delete(handler);
    }

    constructor() {
      // Capture a view of this instance so tests can drive its handlers.
      const view: CapturedClient = {
        onSessionUpdateHandlers: this.onSessionUpdateHandlers,
        onStatusChangeHandlers: this.onStatusChangeHandlers,
        closeHandlers: this.closeHandlers,
        connect: this.connect,
        initialize: this.initialize,
        disconnect: this.disconnect,
        listSessions: this.listSessions,
        setPermissionHandler: this.setPermissionHandler,
        setStdioTransportFactory: this.setStdioTransportFactory,
        // Populated by `setPermissionHandler`; null until the provider installs one.
        permissionHandler: null,
        agentInfo: this.agentInfo,
        capabilities: this.capabilities,
      };
      this.view = view;
      captured.push(view);
    }
  }
  return { AcpClient: FakeAcpClient };
});

// Import AFTER the mock is registered.
import { createAcpProvider } from './provider';
import { loadSession, syncSession } from './actions/sessions';
import { acpStore } from './store/acpStore';
import { sessionStore } from './store/sessionStore';
import { skillStore } from './store/skillStore';
import { normalizeUpdate as normalizeV1Update } from './protocol/v1/normalize';
import { normalizeUpdate as normalizeV2Update } from './protocol/v2/normalize';

// ---------------------------------------------------------------------------
// Helpers — ACP notification shape: { sessionId, update: { sessionUpdate, ... } }
// ---------------------------------------------------------------------------

const SID = 'sess-1';

function textBlock(text: string) {
  return { type: 'text', text, _meta: null, annotations: null };
}
function annotatedTextBlock(text: string) {
  return { type: 'text', text, _meta: null, annotations: { audience: ['assistant'] } };
}
function imageBlock() {
  return { type: 'image', data: 'AAAA', mimeType: 'image/png', _meta: null, annotations: null };
}

function emit(client: CapturedClient, update: Record<string, unknown>): void {
  for (const h of client.onSessionUpdateHandlers) h({ sessionId: SID, update });
}

function getMessages() {
  return sessionStore.getState().sessions.get(SID)?.messages ?? [];
}

/** Concatenated text of the content part of message[idx] (default first). */
function contentText(idx = 0): string {
  const msg = getMessages()[idx];
  if (!msg) return '';
  for (let i = msg.parts.length - 1; i >= 0; i--) {
    const part = msg.parts[i];
    if (part.type === 'content') {
      return (part.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');
    }
  }
  return '';
}

/**
 * Drive the provider-installed permission handler for `sessionId` exactly as the
 * ACP SDK would on an inbound `session/request_permission`. Returns the Promise
 * the handler produced — the test asserts how/whether it settles.
 */
function requestPermission(
  client: CapturedClient,
  sessionId: string,
  options: Array<{ optionId: string }> = [{ optionId: 'allow' }],
): Promise<unknown> {
  const handler = client.permissionHandler;
  if (!handler) throw new Error('provider did not install a permission handler');
  return handler({
    sessionId,
    toolCall: { toolCallId: 'tc-perm', title: 'Needs approval' },
    options,
  });
}

/** Fire the client's `onClose` handlers, simulating the agent process dying. */
function fireClose(client: CapturedClient): void {
  for (const h of client.closeHandlers) h();
}

function resetStores(): void {
  acpStore.setState({
    agents: new Map(),
    workspaces: new Map(),
    activeSessionId: null,
    pendingAuth: null,
  });
  sessionStore.setState({ sessions: new Map() });
  skillStore.setState({ skillsByAgent: new Map() });
}

/** Build a provider with one agent and flush microtasks/timers until ready. */
async function makeProvider(): Promise<{ provider: ReturnType<typeof createAcpProvider>; client: CapturedClient }> {
  const provider = createAcpProvider({
    agents: [{ id: 'a1', name: 'A1', protocol: 'v1', transport: { type: 'http', url: 'http://x' } }],
  });
  // Let Promise.allSettled + connectAgent + initialize resolve.
  await vi.runAllTimersAsync();
  await Promise.resolve();
  await Promise.resolve();
  await vi.runAllTimersAsync();

  expect(captured.length).toBeGreaterThanOrEqual(1);
  return { provider, client: captured[0] };
}

beforeEach(() => {
  resetStores();
  captured.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Provider wiring (smoke)
// ---------------------------------------------------------------------------

describe('ACP v2 session updates', () => {
  it('updates the parent association when a child reports idle without a parent mirror', async () => {
    const { provider, client } = await makeProvider();
    const notify = (sessionId: string, update: Record<string, unknown>) => {
      for (const handler of client.onSessionUpdateHandlers) handler({ sessionId, protocolVersion: 2, update });
    };
    notify(SID, { sessionUpdate: 'subagent_update', sessionId: 'child', title: 'Worker', state: { state: 'running' } });
    const failure = { state: 'idle', stopReason: 'error', error: { code: -32603, message: 'Child failed', data: { retryable: true } },
      usage: { totalTokens: 3, inputTokens: 2, outputTokens: 1 }, _meta: { source: 'child' } };
    notify('child', { sessionUpdate: 'state_update', ...failure });
    expect(sessionStore.getState().sessions.get(SID)?.subagents.get('child')?.state).toEqual(failure);
    expect(sessionStore.getState().sessions.get('child')).toMatchObject({ foreground: failure, isStreaming: false, foregroundState: 'idle' });
    notify(SID, { sessionUpdate: 'subagent_update', sessionId: 'child', state: failure });
    expect(sessionStore.getState().sessions.get(SID)?.subagents.get('child')?.state).toEqual(failure);
    expect(sessionStore.getState().sessions.get('child')?.foreground).toEqual(failure);
    notify('child', { sessionUpdate: 'state_update', state: 'running' });
    expect(sessionStore.getState().sessions.get(SID)?.subagents.get('child')?.state).toEqual({ state: 'running', _meta: undefined, background: undefined });
    provider.destroy();
  });

  it('marks mirrored child activity as unconfirmed when the client closes', async () => {
    const { provider, client } = await makeProvider();
    for (const handler of client.onSessionUpdateHandlers) {
      handler({ sessionId: SID, protocolVersion: 2, update: {
        sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'running' },
      } });
    }
    expect(sessionStore.getState().sessions.get('child')?.foregroundState).toBe('running');
    fireClose(client);
    expect(sessionStore.getState().sessions.get('child')?.foregroundState).toBe('unconfirmed');
    expect(sessionStore.getState().sessions.get(SID)?.subagents.get('child')?.state).toEqual({ state: 'unconfirmed' });
    provider.destroy();
  });

  it('applies mirrored child outcomes once and keeps unrelated clients unchanged on close', async () => {
    const { provider, client } = await makeProvider();
    const notify = (sessionId: string, update: Record<string, unknown>) => {
      for (const handler of client.onSessionUpdateHandlers) handler({ sessionId, protocolVersion: 2, update });
    };
    sessionStore.getState().ensureSession('unrelated');
    sessionStore.getState().setForegroundState('unrelated', 'running');
    notify(SID, { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'running' } });
    notify('child', { sessionUpdate: 'agent_message', messageId: 'answer', content: [textBlock('Partial')] });
    notify(SID, { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'idle', stopReason: 'max_tokens' } });
    expect(sessionStore.getState().sessions.get('child')?.messages[0].stopReason).toBe('max_tokens');
    notify('child', { sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' });
    expect(sessionStore.getState().sessions.get('child')?.messages[0].stopReason).toBe('max_tokens');
    fireClose(client);
    expect(sessionStore.getState().sessions.get('child')?.foregroundState).toBe('idle');
    expect(sessionStore.getState().sessions.get('unrelated')?.foregroundState).toBe('running');
    provider.destroy();
  });
  it('stores background work, subagents, terminal capabilities and full errors in the domain model', async () => {
    const { provider, client } = await makeProvider();
    const update = (value: Record<string, unknown>) => {
      for (const handler of client.onSessionUpdateHandlers) handler({ sessionId: SID, protocolVersion: 2, update: value });
    };
    update({ sessionUpdate: 'state_update', state: 'running', background: [{ type: 'terminal', terminalId: 't' }] });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'tc', status: 'paused', capabilities: { cancel: {} } });
    update({ sessionUpdate: 'terminal_update', terminalId: 't', size: { cols: 80, rows: 24 }, capabilities: { cancel: {} } });
    update({ sessionUpdate: 'subagent_update', sessionId: 'child', title: 'Worker', capabilities: { cancel: {} }, state: { state: 'running' } });
    update({ sessionUpdate: '_custom_progress', progress: 3 });
    update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', background: [],
      error: { code: -32603, message: 'failure', data: { retryable: true } }, usage: { totalTokens: 4, inputTokens: 3, outputTokens: 1 } });
    const data = sessionStore.getState().sessions.get(SID)!;
    expect(data.foreground).toMatchObject({ background: [], error: { code: -32603, data: { retryable: true } }, usage: { totalTokens: 4 } });
    expect(data.pendingToolCalls.get('tc')).toMatchObject({ status: 'paused', canCancel: true });
    expect(data.terminals.get('t')).toMatchObject({ size: { cols: 80, rows: 24 }, canCancel: true });
    expect(data.subagents.get('child')).toMatchObject({ title: 'Worker', canCancel: true, state: { state: 'running' } });
    expect(data.protocolUpdates.get('_custom_progress')?.raw).toMatchObject({ protocolVersion: 2, value: { update: { progress: 3 } } });
    provider.destroy();
  });
  it('correlates only user echoes and reports idle independently of pending submissions', async () => {
    const { provider, client } = await makeProvider();
    const update = (value: Record<string, unknown>) => {
      for (const handler of client.onSessionUpdateHandlers) handler({ sessionId: SID, protocolVersion: 2, update: value });
    };
    const store = sessionStore.getState();
    store.ensureSession(SID);
    store.addSubmission(SID, { id: 's', content: [], state: { status: 'pending' } });
    store.settleSubmission(SID, 's', { status: 'accepted', receipt: { messageId: 'm1' }, echoed: false });
    update({ sessionUpdate: 'agent_thought', messageId: 'm1', content: [textBlock('Thinking')] });
    expect(sessionStore.getState().sessions.get(SID)?.submissions.get('s')?.state).toMatchObject({ echoed: false });
    update({ sessionUpdate: 'user_message_chunk', messageId: 'm1', content: textBlock('Actual user message') });
    expect(sessionStore.getState().sessions.get(SID)?.submissions.get('s')?.state).toMatchObject({ echoed: true });
    store.addSubmission(SID, { id: 's2', content: [], state: { status: 'pending' } });
    update({ sessionUpdate: 'state_update', state: 'running' });
    update({ sessionUpdate: 'state_update', state: 'requires_action' });
    expect(sessionStore.getState().sessions.get(SID)?.isStreaming).toBe(true);
    update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { code: -32603, message: 'Model unavailable' } });
    const data = sessionStore.getState().sessions.get(SID)!;
    expect(data.isStreaming).toBe(false);
    expect(data.submissions.get('s2')?.state).toEqual({ status: 'pending' });
    expect(data.foregroundError).toBe('Model unavailable');
    update({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { code: -32603, message: 'Repeated snapshot' } });
    expect(sessionStore.getState().sessions.get(SID)?.foregroundError).toBe('Repeated snapshot');
    provider.destroy();
  });
  it('keeps same-ID messages and thoughts separate and patches metadata by key', async () => {
    const { provider, client } = await makeProvider();
    const update = (value: Record<string, unknown>) => {
      for (const handler of client.onSessionUpdateHandlers) handler({ sessionId: SID, protocolVersion: 2, update: value });
    };
    update({ sessionUpdate: 'agent_thought_chunk', messageId: 'shared', content: textBlock('Thinking') });
    update({ sessionUpdate: 'agent_message', messageId: 'shared', content: [textBlock('Answer')], _meta: { keep: true, remove: 1 } });
    update({ sessionUpdate: 'user_message', messageId: 'shared', content: [textBlock('Question')] });
    update({ sessionUpdate: 'agent_message', messageId: 'shared', _meta: { remove: null, added: true } });
    expect(new Set(getMessages().map((message) => message.id)).size).toBe(3);
    expect(getMessages()).toMatchObject([
      { role: 'agent', protocolMessageId: 'shared', parts: [{ type: 'thought' }] },
      { role: 'agent', protocolMessageId: 'shared', _meta: { keep: true, added: true }, parts: [{ type: 'content' }] },
      { role: 'user', protocolMessageId: 'shared' },
    ]);
    expect(getMessages()[1]._meta).not.toHaveProperty('remove');
    provider.destroy();
  });

  it('replaces and removes Markdown plans without removing other timeline entries', async () => {
    const { provider, client } = await makeProvider();
    const update = (value: Record<string, unknown>) => {
      for (const handler of client.onSessionUpdateHandlers) handler({ sessionId: SID, protocolVersion: 2, update: value });
    };
    update({ sessionUpdate: 'agent_message', messageId: 'empty' });
    update({ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'plan', content: '# First' } });
    const planMessage = getMessages()[1].id;
    update({ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: 'plan', content: '# Second' } });
    expect(getMessages()[1]).toMatchObject({ id: planMessage, parts: [{ type: 'plan', markdown: '# Second' }] });
    update({ sessionUpdate: 'plan_removed', planId: 'plan' });
    expect(getMessages()).toMatchObject([{ protocolMessageId: 'empty' }]);
    provider.destroy();
  });

  it('dismisses only the permission cancelled by the agent', async () => {
    const { provider, client } = await makeProvider();
    const abort = new AbortController();
    const request = { sessionId: SID, toolCall: { toolCallId: 'tc' }, options: [] };
    const cancelled = client.permissionHandler!(request, abort.signal);
    const remaining = client.permissionHandler!(request);
    abort.abort();
    await expect(cancelled).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(sessionStore.getState().sessions.get(SID)?.pendingPermissions).toHaveLength(1);
    fireClose(client);
    await expect(remaining).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    provider.destroy();
  });
});

describe('createAcpProvider — wiring', () => {
  it('passes the explicit protocol preference into the client connection', async () => {
    const provider = createAcpProvider({ agents: [{ id: 'v2', name: 'V2', protocol: 'v2',
      transport: { type: 'http', url: 'http://x' } }] });
    await vi.runAllTimersAsync();
    expect(captured[0].connect).toHaveBeenCalledWith({ type: 'http', url: 'http://x' }, 'v2');
    provider.destroy();
  });
  it('registers the agent in the store and flips ready after init', async () => {
    const { provider } = await makeProvider();
    expect(acpStore.getState().agents.has('a1')).toBe(true);
    expect(provider.ready).toBe(true);
    provider.destroy();
  });

  it('getClient returns the connected client', async () => {
    const { provider } = await makeProvider();
    expect(provider.getClient('a1')).toBeDefined();
    expect(provider.getClient('nope')).toBeNull();
    provider.destroy();
  });

  it('subscribe fires when ready flips', async () => {
    const fn = vi.fn();
    const provider = createAcpProvider({
      agents: [{ id: 'a1', name: 'A1', protocol: 'v1', transport: { type: 'http', url: 'http://x' } }],
    });
    const unsub = provider.subscribe(fn);
    await vi.runAllTimersAsync();
    await Promise.resolve();
    expect(fn).toHaveBeenCalled();
    unsub();
    provider.destroy();
  });
});

// ---------------------------------------------------------------------------
// Chunk batching — the core behavior under test
// ---------------------------------------------------------------------------

describe('createAcpProvider — chunk batching', () => {
  it('does not merge consecutive v1 messages with distinct agent IDs', async () => {
    const { provider, client } = await makeProvider();
    emit(client, { sessionUpdate: 'agent_message_chunk', messageId: 'first', content: textBlock('One') });
    emit(client, { sessionUpdate: 'agent_message_chunk', messageId: 'second', content: textBlock('Two') });
    await vi.runAllTimersAsync();
    expect(getMessages().map((message) => message.id)).toEqual(['first', 'second']);
    provider.destroy();
  });
  it('buffers consecutive text chunks and flushes them as one merged message after the window', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Hel'), messageId: 'm1' });
    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('lo'), messageId: 'm1' });

    // Within the 16ms window → nothing committed yet.
    expect(getMessages()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(16);

    expect(getMessages()).toHaveLength(1);
    expect(getMessages()[0].role).toBe('agent');
    expect(contentText(0)).toBe('Hello');
    provider.destroy();
  });

  it('flushes buffered text BEFORE applying a non-text block (ordering preserved)', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Hel'), messageId: 'm1' });
    emit(client, { sessionUpdate: 'agent_message_chunk', content: imageBlock(), messageId: 'm1' });

    // Non-text block forces immediate flush of buffered text, then appends.
    expect(getMessages()).toHaveLength(1);
    const part = getMessages()[0].parts[0];
    expect(part.type).toBe('content');
    if (part.type === 'content') {
      expect(part.content[0]).toMatchObject({ type: 'text', text: 'Hel' });
      expect(part.content[1]).toMatchObject({ type: 'image' });
    }
    provider.destroy();
  });

  it('does NOT merge annotated text onto the previous plain text block', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Hel'), messageId: 'm1' });
    // Annotated text is not a batchable text block → flush + direct append.
    emit(client, { sessionUpdate: 'agent_message_chunk', content: annotatedTextBlock('lo'), messageId: 'm1' });

    await vi.advanceTimersByTimeAsync(16);

    const part = getMessages()[0].parts[0];
    if (part.type === 'content') {
      expect(part.content).toHaveLength(2);
      expect(part.content[0]).toMatchObject({ type: 'text', text: 'Hel' });
      expect(part.content[1]).toMatchObject({ type: 'text', text: 'lo' });
    }
    provider.destroy();
  });

  it('flushes buffered text before a tool_call and upserts the tool call', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('thinking'), messageId: 'm1' });
    emit(client, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Read file',
      status: 'in_progress',
      kind: 'read',
      content: [],
      locations: [],
      rawInput: null,
      rawOutput: null,
    });

    const msg = getMessages()[0];
    expect(msg.role).toBe('agent');
    const partTypes = msg.parts.map((p) => p.type);
    expect(partTypes).toContain('content');
    expect(partTypes).toContain('tool_calls');
    expect(contentText(0)).toBe('thinking');
    expect(sessionStore.getState().sessions.get(SID)!.pendingToolCalls.has('tc-1')).toBe(true);
    provider.destroy();
  });

  it('routes agent_message_chunk vs user_message_chunk to separate messages', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('agent says'), messageId: 'a1' });
    emit(client, { sessionUpdate: 'user_message_chunk', content: textBlock('user says'), messageId: 'u1' });

    await vi.advanceTimersByTimeAsync(16);

    const msgs = getMessages();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('agent');
    expect(msgs[1].role).toBe('user');
    provider.destroy();
  });

  it('routes agent_thought_chunk through appendThought', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'agent_thought_chunk', content: textBlock('thin'), messageId: 'th1' });
    emit(client, { sessionUpdate: 'agent_thought_chunk', content: textBlock('king'), messageId: 'th1' });

    await vi.advanceTimersByTimeAsync(16);

    const part = getMessages()[0].parts[0];
    expect(part.type).toBe('thought');
    if (part.type === 'thought') {
      expect((part.thought as Array<{ text: string }>).map((b) => b.text).join('')).toBe('thinking');
    }
    provider.destroy();
  });

  it('isolates per-session buffers (another session’s tool call does not flush this session’s text)', async () => {
    const { provider, client } = await makeProvider();
    const SID2 = 'sess-2';

    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('s1-text'), messageId: 'm1' });
    // Emit a tool_call on a DIFFERENT session.
    for (const h of client.onSessionUpdateHandlers) {
      h({
        sessionId: SID2,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-2',
          title: 'T',
          status: 'in_progress',
          content: [],
          locations: [],
          rawInput: null,
          rawOutput: null,
        },
      });
    }

    // Session 1’s buffer was not flushed by the other session’s tool call.
    expect(getMessages()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(16);
    expect(contentText(0)).toBe('s1-text');
    provider.destroy();
  });

  it('routes plan / usage_update / session_info_update / config_option_update / available_commands_update', async () => {
    const { provider, client } = await makeProvider();
    // ensureSession is called by the handler on the first update; but for the
    // non-message updates we attach the session to a workspace too so
    // session_info_update can be routed into acpStore.
    acpStore.getState().addWorkspace('/w');
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: true });

    emit(client, {
      sessionUpdate: 'plan',
      entries: [{ content: 'step', priority: 'high', status: 'pending' }],
    });
    expect(sessionStore.getState().sessions.get(SID)!.plan).toHaveLength(1);

    emit(client, { sessionUpdate: 'usage_update', size: 100, used: 50, _meta: null });
    expect(sessionStore.getState().sessions.get(SID)!.usage).toMatchObject({ size: 100, used: 50 });

    emit(client, { sessionUpdate: 'session_info_update', title: 'New Title', updatedAt: '2026-01-01' });
    expect(acpStore.getState().workspaces.get('/w')!.sessions.get(SID)!.title).toBe('New Title');

    emit(client, {
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'model', type: 'select', name: 'Model', options: [] } as unknown as any],
    });
    expect(sessionStore.getState().sessions.get(SID)!.configOptions).toHaveLength(1);

    emit(client, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'plan', description: 'make a plan' }],
    });
    expect(sessionStore.getState().sessions.get(SID)!.availableCommands).toHaveLength(1);

    provider.destroy();
  });

  it('destroy() flushes pending buffered text so no data is lost', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('unflushed'), messageId: 'm1' });
    expect(getMessages()).toHaveLength(0);

    provider.destroy();

    // Destroy flushes the pending batch even though the timer never fired.
    expect(getMessages()).toHaveLength(1);
    expect(contentText(0)).toBe('unflushed');
  });
});

// ---------------------------------------------------------------------------
// Permission lifecycle — the provider must settle outstanding permission
// Promises when a session is removed or the agent disconnects, otherwise the
// agent's `session/request_permission` RPC hangs forever and the Promise leaks.
// ---------------------------------------------------------------------------
describe('createAcpProvider — permission lifecycle', () => {
  it('rejects a pending permission when the session is removed', async () => {
    const { provider, client } = await makeProvider();

    const p = requestPermission(client, SID);
    // Still pending — no user response, no resolution yet.
    const pending = vi.fn();
    p.then(pending);
    await Promise.resolve();
    expect(pending).not.toHaveBeenCalled();
    expect(sessionStore.getState().sessions.get(SID)!.pendingPermissions).toHaveLength(1);

    // Removing the session must reject the orphaned permission Promise.
    sessionStore.getState().removeSession(SID);
    await Promise.resolve();
    await Promise.resolve();
    expect(pending).toHaveBeenCalledTimes(1);
    expect(await p).toMatchObject({ outcome: { outcome: 'cancelled' } });
    // Session (and its pending queue) is gone.
    expect(sessionStore.getState().sessions.has(SID)).toBe(false);
    provider.destroy();
  });

  it('rejects a pending permission when the session is reset', async () => {
    const { provider, client } = await makeProvider();

    const p = requestPermission(client, SID);
    sessionStore.getState().resetSession(SID);
    await Promise.resolve();
    await Promise.resolve();
    // Reset re-creates the session entry but with an empty queue; the Promise settled.
    expect(await p).toMatchObject({ outcome: { outcome: 'cancelled' } });
    expect(sessionStore.getState().sessions.get(SID)!.pendingPermissions).toHaveLength(0);
    provider.destroy();
  });

  it('rejects pending permissions for the disconnecting client on close', async () => {
    const { provider, client } = await makeProvider();
    // Have the agent report SID as one of its sessions so the workspace refresh
    // (triggered by addWorkspace) reconciles to [SID] rather than [] — otherwise
    // the auto-refresh would correctly orphan the manually-added session and drop
    // its message cache before close fires, masking the permission cleanup.
    client.listSessions.mockResolvedValue({
      sessions: [{ sessionId: SID, cwd: '/w', title: null, updatedAt: null }],
      nextCursor: null,
    });
    // Attach the session to a workspace so it maps to agent 'a1'.
    acpStore.getState().addWorkspace('/w');
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: true });
    // Let the workspace-refresh `listSessions` settle so the session is reconciled.
    await vi.runAllTimersAsync();
    await Promise.resolve();

    const p1 = requestPermission(client, SID);
    const p2 = requestPermission(client, SID); // a second queued request
    expect(sessionStore.getState().sessions.get(SID)!.pendingPermissions).toHaveLength(2);

    // Simulate the agent process dying → client fires onClose.
    fireClose(client);
    await Promise.resolve();
    await Promise.resolve();

    // Both pending Promises settle with `cancelled`; the dialog queue is cleared.
    expect(await p1).toMatchObject({ outcome: { outcome: 'cancelled' } });
    expect(await p2).toMatchObject({ outcome: { outcome: 'cancelled' } });
    expect(sessionStore.getState().sessions.get(SID)!.pendingPermissions).toHaveLength(0);
    provider.destroy();
  });

  it('reject is idempotent — explicit deny after a close does not double-settle', async () => {
    const { provider, client } = await makeProvider();
    acpStore.getState().addWorkspace('/w');
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: true });

    let settled = 0;
    const p = requestPermission(client, SID);
    p.then(() => { settled++; });

    fireClose(client);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(1);

    // A stray late `denyPermission` (e.g. a stale UI action) must NOT settle again.
    const { denyPermission } = await import('./actions/permission');
    expect(() => denyPermission(SID)).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(1);
    provider.destroy();
  });
});

// ---------------------------------------------------------------------------
// Agent removal — `removeAgent` must also drop the agent's skill catalog so
// the per-agent `skillsByAgent` Map doesn't grow unbounded as agents cycle.
// ---------------------------------------------------------------------------
describe('createAcpProvider — removeAgent cleans up skillStore', () => {
  it('drops the removed agent’s skill catalog', async () => {
    const { provider } = await makeProvider();
    skillStore.getState().setAgentSkills('a1', [{ id: 'sk-1', name: 'Skill One' }]);
    expect(skillStore.getState().skillsByAgent.has('a1')).toBe(true);

    await provider.removeAgent('a1');

    expect(acpStore.getState().agents.has('a1')).toBe(false);
    expect(skillStore.getState().skillsByAgent.has('a1')).toBe(false);
    provider.destroy();
  });

  it('leaves other agents’ skill catalogs intact', async () => {
    const provider = createAcpProvider({
      agents: [
        { id: 'a1', name: 'A1', protocol: 'v1', transport: { type: 'http', url: 'http://x' } },
        { id: 'a2', name: 'A2', protocol: 'v1', transport: { type: 'http', url: 'http://y' } },
      ],
    });
    await vi.runAllTimersAsync();
    await Promise.resolve();
    await Promise.resolve();
    await vi.runAllTimersAsync();

    skillStore.getState().setAgentSkills('a1', [{ id: 'sk-1', name: 'Skill One' }]);
    skillStore.getState().setAgentSkills('a2', [{ id: 'sk-2', name: 'Skill Two' }]);

    await provider.removeAgent('a1');

    expect(skillStore.getState().skillsByAgent.has('a1')).toBe(false);
    expect(skillStore.getState().skillsByAgent.has('a2')).toBe(true);
    provider.destroy();
  });

  it('clears isStreaming on unhandled _acp_prompt_finished update and supports reconnectAgent', async () => {
    const { provider, client } = await makeProvider();
    sessionStore.getState().ensureSession('s-reload');
    sessionStore.getState().setIsStreaming('s-reload', true);

    for (const h of client.onSessionUpdateHandlers) {
      h({
        sessionId: 's-reload',
        update: { sessionUpdate: '_acp_prompt_finished', stopReason: 'end_turn' },
      });
    }

    expect(sessionStore.getState().sessions.get('s-reload')?.isStreaming).toBe(false);

    await provider.reconnectAgent('a1');
    expect(acpStore.getState().agents.get('a1')?.status).toBe('connected');
    provider.destroy();
  });

  it('reconnectAgent marks sessions unloaded and preserves preserveSessionIds across page-1 refresh', async () => {
    const { provider } = await makeProvider();
    acpStore.getState().addWorkspace('/w');
    await vi.runAllTimersAsync();

    // Seed page-1 session, a page-2 split-pane session, and a stale page-2 session (all loaded=true)
    acpStore.getState().addSession({ id: 's-p1', cwd: '/w', agentId: 'a1', loaded: true });
    acpStore.getState().addSession({ id: 's-pane', cwd: '/w', agentId: 'a1', loaded: true });
    acpStore.getState().addSession({ id: 's-stale', cwd: '/w', agentId: 'a1', loaded: true });
    sessionStore.getState().ensureSession('s-p1');
    sessionStore.getState().ensureSession('s-pane');
    sessionStore.getState().ensureSession('s-stale');

    // Reconnect while preserving 's-pane'; the new client's page-1 list only returns 's-p1'
    const reconnectPromise = provider.reconnectAgent('a1', {
      preserveSessionIds: new Set(['s-pane']),
    });
    // Wait until new client is constructed and set up listSessions response
    await Promise.resolve();
    const newClient = captured[captured.length - 1];
    newClient.listSessions.mockResolvedValue({
      sessions: [{ sessionId: 's-p1', cwd: '/w', title: 'Page 1', updatedAt: null }],
      nextCursor: 'page-2',
    });

    await reconnectPromise;
    await vi.runAllTimersAsync();
    await Promise.resolve();

    const ws = acpStore.getState().workspaces.get('/w')!;
    // Both s-p1 and preserved s-pane survive, and BOTH are marked loaded=false so clicking reloads
    expect(ws.sessions.has('s-p1')).toBe(true);
    expect(ws.sessions.get('s-p1')!.loaded).toBe(false);
    expect(ws.sessions.has('s-pane')).toBe(true);
    expect(ws.sessions.get('s-pane')!.loaded).toBe(false);
    expect(sessionStore.getState().sessions.has('s-pane')).toBe(true);
    // Unpreserved page-2 session is pruned
    expect(ws.sessions.has('s-stale')).toBe(false);
    expect(sessionStore.getState().sessions.has('s-stale')).toBe(false);

    provider.destroy();
  });

  it('automatically preserves background sessions with queuedMessages across reconnectAgent', async () => {
    const { provider } = await makeProvider();
    acpStore.getState().addWorkspace('/w');
    await vi.runAllTimersAsync();

    acpStore.getState().addSession({ id: 's-p1', cwd: '/w', agentId: 'a1', loaded: true });
    acpStore.getState().addSession({ id: 's-bg-queued', cwd: '/w', agentId: 'a1', loaded: true });
    acpStore.getState().addSession({ id: 's-bg-empty', cwd: '/w', agentId: 'a1', loaded: true });
    sessionStore.getState().ensureSession('s-p1');
    sessionStore.getState().ensureSession('s-bg-queued');
    sessionStore.getState().ensureSession('s-bg-empty');
    sessionStore.getState().enqueueMessage('s-bg-queued', {
      id: 'q-bg',
      content: [textBlock('background queued prompt')],
      queuedAt: 1,
    });

    // Reconnect WITHOUT passing s-bg-queued in options.preserveSessionIds
    const reconnectPromise = provider.reconnectAgent('a1');
    await Promise.resolve();
    const newClient = captured[captured.length - 1];
    newClient.listSessions.mockResolvedValue({
      sessions: [{ sessionId: 's-p1', cwd: '/w', title: 'Page 1', updatedAt: null }],
      nextCursor: 'page-2',
    });

    await reconnectPromise;
    await vi.runAllTimersAsync();
    await Promise.resolve();

    const ws = acpStore.getState().workspaces.get('/w')!;
    expect(ws.sessions.has('s-bg-queued')).toBe(true);
    expect(sessionStore.getState().sessions.has('s-bg-queued')).toBe(true);
    expect(sessionStore.getState().sessions.get('s-bg-queued')!.queuedMessages).toHaveLength(1);
    expect(ws.sessions.has('s-bg-empty')).toBe(false);
    expect(sessionStore.getState().sessions.has('s-bg-empty')).toBe(false);

    provider.destroy();
  });

  it('_acp_permission_resolved dismisses pending permission locally without firing wire cancelled', async () => {
    const { provider, client } = await makeProvider();
    sessionStore.getState().ensureSession(SID);

    let settled = false;
    const permPromise = client.permissionHandler!({
      sessionId: SID,
      toolCall: { toolCallId: 'tc-a', title: 'Tool A' },
      options: [{ optionId: 'allow' }],
    });
    permPromise.then(() => { settled = true; });

    const permPromiseB = client.permissionHandler!({
      sessionId: SID,
      toolCall: { toolCallId: 'tc-b', title: 'Tool B' },
      options: [{ optionId: 'allow' }],
    });
    let settledB = false;
    permPromiseB.then(() => { settledB = true; });

    expect(sessionStore.getState().sessions.get(SID)!.pendingPermissions).toHaveLength(2);

    // Peer tab resolved tc-a
    emit(client, { sessionUpdate: '_acp_permission_resolved', toolCallId: 'tc-a' });
    await Promise.resolve();
    await Promise.resolve();

    expect(sessionStore.getState().sessions.get(SID)!.pendingPermissions).toHaveLength(1);
    expect(sessionStore.getState().sessions.get(SID)!.pendingPermissions[0].toolCall.toolCallId).toBe('tc-b');
    // Neither permission settled with wire `cancelled`
    expect(settled).toBe(false);
    expect(settledB).toBe(false);

    // Broadcasting for an unknown session does not create a ghost entry
    for (const h of client.onSessionUpdateHandlers) {
      h({ sessionId: 'unknown-sess', update: { sessionUpdate: '_acp_permission_resolved', toolCallId: 'tc-x' } });
    }
    expect(sessionStore.getState().sessions.has('unknown-sess')).toBe(false);

    provider.destroy();
  });

  it('flushes 16ms chunk batcher synchronously BEFORE queued prompt sends on idle loadSession', async () => {
    const { provider, client } = await makeProvider();
    acpStore.getState().addWorkspace('/w');
    await vi.runAllTimersAsync();
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: false });
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().enqueueMessage(SID, {
      id: 'q1',
      content: [textBlock('queued user follow-up')],
      queuedAt: 1,
    });

    const promptSpy = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const loadClient = {
      status: 'connected' as const,
      loadSession: vi.fn(async () => {
        // Replay buffered text chunks into provider's 16ms chunk batcher
        emit(client, {
          sessionUpdate: 'agent_message_chunk',
          content: textBlock('Replayed assistant answer'),
        });
        // Do NOT advance fake timers by 16ms — batcher still holds the chunk!
        return { configOptions: [] };
      }),
      prompt: promptSpy,
    };

    await loadSession(loadClient as never, SID, '/w');

    // Without advancing the 16ms timer, replayed text MUST already be committed
    // BEFORE the queued user prompt's optimistic user message.
    expect(promptSpy).toHaveBeenCalledTimes(1);
    const msgs = getMessages();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('agent');
    expect(contentText(0)).toBe('Replayed assistant answer');
    expect(msgs[1].role).toBe('user');
    expect(contentText(1)).toBe('queued user follow-up');
    expect(sessionStore.getState().sessions.get(SID)!.queuedMessages).toEqual([]);

    provider.destroy();
  });

  it('ignores leaked live transcript updates for unloaded sessions before loadSession starts', async () => {
    const { provider, client } = await makeProvider();
    acpStore.getState().addWorkspace('/w');
    await vi.runAllTimersAsync();
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: false });

    // Live agent reply + tool call leak in after reconnect BEFORE loadSession runs
    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Leaked tail reply') });
    emit(client, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-leak',
      title: 'Leaked tool',
      status: 'in_progress',
      kind: 'execute',
      content: [],
      locations: [],
      rawInput: null,
      rawOutput: null,
    });
    await vi.advanceTimersByTimeAsync(20);

    // Must be ignored — sessionStore should not hold out-of-order leaked tail messages
    expect(getMessages()).toHaveLength(0);

    // Now loadSession replays canonical order: initial user message -> tool call -> agent reply
    const loadClient = {
      status: 'connected' as const,
      loadSession: vi.fn(async () => {
        emit(client, { sessionUpdate: 'user_message_chunk', content: textBlock('Initial user prompt') });
        emit(client, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'Real tool',
          status: 'completed',
          kind: 'read',
          content: [],
          locations: [],
          rawInput: null,
          rawOutput: null,
        });
        emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Real agent reply') });
        return { configOptions: [] };
      }),
    };

    await loadSession(loadClient as never, SID, '/w');

    const msgs = getMessages();
    expect(msgs.map((m) => m.role)).toEqual(['user', 'agent', 'agent']);
    expect(contentText(0)).toBe('Initial user prompt');
    expect(contentText(2)).toBe('Real agent reply');

    provider.destroy();
  });

  it('splits consecutive user_message_chunk text updates without messageId into separate user bubbles while grouping image+text', async () => {
    const { provider, client } = await makeProvider();

    emit(client, { sessionUpdate: 'user_message_chunk', content: textBlock('First message with typo') });
    emit(client, { sessionUpdate: 'user_message_chunk', content: textBlock('Typo fix') });
    emit(client, { sessionUpdate: 'user_message_chunk', content: imageBlock() });
    emit(client, { sessionUpdate: 'user_message_chunk', content: textBlock('Image caption') });
    await vi.advanceTimersByTimeAsync(20);

    const msgs = getMessages();
    expect(msgs.map((m) => m.role)).toEqual(['user', 'user', 'user']);
    expect(contentText(0)).toBe('First message with typo');
    expect(contentText(1)).toBe('Typo fix');
    const imgCaptionPart = msgs[2].parts.find((p) => p.type === 'content');
    expect(imgCaptionPart && imgCaptionPart.type === 'content' ? imgCaptionPart.content.map((b) => b.type) : []).toEqual([
      'image',
      'text',
    ]);

    provider.destroy();
  });

  it('commits pendingSteers and applies the triggering thought/agent chunk synchronously in one tick', async () => {
    const { provider, client } = await makeProvider();
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().addPendingSteer(SID, {
      id: 'st-1',
      content: [textBlock('Follow-up steer')],
      sentAt: 1000,
      activeToolCallIdsAtSend: [],
    });

    // Emit an agent_thought_chunk — must commit the pending steer AND append the thought
    // synchronously (without waiting 16ms) so the UI paints both in one frame.
    emit(client, { sessionUpdate: 'agent_thought_chunk', content: textBlock('Thinking about steer') });

    const sess = sessionStore.getState().sessions.get(SID)!;
    expect(sess.pendingSteers).toEqual([]);
    const msgs = getMessages();
    expect(msgs.map((m) => m.role)).toEqual(['user', 'agent']);
    expect(contentText(0)).toBe('Follow-up steer');
    const thoughtPart = msgs[1].parts.find((p) => p.type === 'thought');
    expect(
      thoughtPart && thoughtPart.type === 'thought' && thoughtPart.thought[0]?.type === 'text'
        ? (thoughtPart.thought[0] as { text: string }).text
        : '',
    ).toBe('Thinking about steer');

    provider.destroy();
  });

  it('tracks _meta.acpSync cursor, deduplicates already-applied seqs, accepts updates while isSyncing, and merges mid-stream chunks', async () => {
    const { provider, client } = await makeProvider();
    acpStore.getState().addWorkspace('/w');
    await vi.runAllTimersAsync();
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: false });

    // Hydrate a cached mid-stream snapshot (as after page reload or reconnect)
    sessionStore.getState().hydrateSessionSnapshot(SID, {
      messages: [
        {
          id: 'agent-1',
          role: 'agent',
          timestamp: 1000,
          parts: [{ type: 'content', content: [textBlock('Hello ')] }],
        },
      ],
      syncCursor: { epoch: 'ep-1', generation: 1, seq: 5, clientId: 'tab-x' },
    });

    const emitWithSync = (update: Record<string, unknown>, seq: number) => {
      for (const h of client.onSessionUpdateHandlers) {
        h({
          sessionId: SID,
          update,
          _meta: { acpSync: { epoch: 'ep-1', generation: 1, seq } },
        });
      }
    };

    // While unloaded and NOT syncing, transcript updates AND non-transcript updates
    // (such as broadcast usage_update) must NOT advance the syncCursor.
    emitWithSync({ sessionUpdate: 'agent_message_chunk', content: textBlock('IGNORED') }, 6);
    emitWithSync({ sessionUpdate: 'usage_update', used: 1000, size: 100000 }, 7);
    await vi.advanceTimersByTimeAsync(20);
    expect(sessionStore.getState().sessions.get(SID)?.syncCursor?.seq).toBe(5);
    expect(contentText(0)).toBe('Hello ');

    // Also verify an unloaded, empty session (not yet in acpStore or loaded:false)
    // does NOT receive a bogus syncCursor from a broadcast usage_update.
    const EMPTY_SID = 'sess-empty-broadcast';
    for (const h of client.onSessionUpdateHandlers) {
      h({
        sessionId: EMPTY_SID,
        update: { sessionUpdate: 'usage_update', used: 500, size: 100000 },
        _meta: { acpSync: { epoch: 'ep-1', generation: 1, seq: 99 } },
      });
    }
    expect(sessionStore.getState().sessions.get(EMPTY_SID)?.syncCursor ?? null).toBeNull();

    // Start incremental sync: duplicate seq <= 5 is dropped, seq 6 merges into 'agent-1'!
    sessionStore.getState().setIsSyncing(SID, true);
    emitWithSync({ sessionUpdate: 'agent_message_chunk', content: textBlock('DUPLICATE') }, 5);
    emitWithSync({ sessionUpdate: 'agent_message_chunk', content: textBlock('world!') }, 6);
    await vi.advanceTimersByTimeAsync(20);

    const msgs = getMessages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0].id).toBe('agent-1');
    expect(contentText(0)).toBe('Hello world!');
    expect(sessionStore.getState().sessions.get(SID)?.syncCursor?.seq).toBe(6);

    provider.destroy();
  });

  it('commits pendingSteers when model starts a new tool call or thought while a background tool stays in_progress', async () => {
    const { provider, client } = await makeProvider();
    sessionStore.getState().ensureSession(SID);

    // Simulate a background run_command tool remaining `in_progress`, followed by an agent status reply.
    emit(client, {
      sessionUpdate: 'tool_call',
      toolCallId: 'bg-task-619',
      title: 'Run benchmark',
      kind: 'execute',
      status: 'in_progress',
      content: [],
      locations: [],
      rawInput: null,
      rawOutput: null,
    });
    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Benchmark running in background.') });
    await vi.advanceTimersByTimeAsync(20);

    // Time passes while the agent waits for the background task, then the user steers.
    await vi.advanceTimersByTimeAsync(5000);
    sessionStore.getState().addPendingSteer(SID, {
      id: 'st-bg',
      content: [textBlock('Why is this special-cased?')],
      sentAt: Date.now(),
      activeToolCallIdsAtSend: ['bg-task-619'],
    });

    // Progress updates on the existing background tool itself must NOT commit the steer.
    emit(client, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bg-task-619',
      status: 'in_progress',
    });
    expect(sessionStore.getState().sessions.get(SID)?.pendingSteers).toHaveLength(1);

    // Model wakes up and invokes a brand-new tool (`manage_task`) while `bg-task-619` is still in_progress.
    emit(client, {
      sessionUpdate: 'tool_call',
      toolCallId: 'manage-task-622',
      title: 'Check task status',
      kind: 'other',
      status: 'in_progress',
      content: [],
      locations: [],
      rawInput: null,
      rawOutput: null,
    });
    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Not a special case.') });
    await vi.advanceTimersByTimeAsync(20);

    const sess = sessionStore.getState().sessions.get(SID)!;
    expect(sess.pendingSteers).toEqual([]);
    const msgs = getMessages();
    const userIdx = msgs.findIndex((m) => m.role === 'user');
    expect(userIdx).toBeGreaterThan(0);
    expect(contentText(userIdx)).toBe('Why is this special-cased?');
    expect(contentText(msgs.length - 1)).toBe('Not a special case.');

    provider.destroy();
  });

  it('commits pendingSteers on direct agent reply after an idle wait even while a background tool stays in_progress', async () => {
    const { provider, client } = await makeProvider();
    sessionStore.getState().ensureSession(SID);

    emit(client, {
      sessionUpdate: 'tool_call',
      toolCallId: 'bg-task-1',
      title: 'Long command',
      kind: 'execute',
      status: 'in_progress',
      content: [],
      locations: [],
      rawInput: null,
      rawOutput: null,
    });
    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Waiting on task.') });
    await vi.advanceTimersByTimeAsync(20);

    // 3s idle wait before user sends steer
    await vi.advanceTimersByTimeAsync(3000);
    sessionStore.getState().addPendingSteer(SID, {
      id: 'st-direct',
      content: [textBlock('Quick question')],
      sentAt: Date.now(),
      activeToolCallIdsAtSend: ['bg-task-1'],
    });

    // Model replies directly with text (no thought, no new tool call)
    emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Direct answer.') });
    await vi.advanceTimersByTimeAsync(20);

    expect(sessionStore.getState().sessions.get(SID)?.pendingSteers).toEqual([]);
    const msgs = getMessages();
    const userIdx = msgs.findIndex((m) => m.role === 'user');
    expect(userIdx).toBeGreaterThan(0);
    expect(contentText(userIdx)).toBe('Quick question');
    expect(contentText(msgs.length - 1)).toBe('Direct answer.');

    provider.destroy();
  });
});

describe('createAcpProvider — reconnect sync cursor & idempotent user echo', () => {
  const emitWithSync = (
    client: CapturedClient,
    update: Record<string, unknown>,
    acpSync: { epoch: string; generation: number; seq: number },
  ) => {
    for (const h of client.onSessionUpdateHandlers) {
      h({ sessionId: SID, update, _meta: { acpSync } });
    }
  };

  it('skips duplicate user_message_chunk matching an optimistic user message id and advances cursor on _acp_sync_cursor', async () => {
    const { provider, client } = await makeProvider();
    client.listSessions.mockResolvedValue({
      sessions: [{ sessionId: SID, cwd: '/w', title: null, updatedAt: null }],
      nextCursor: null,
    });
    acpStore.getState().addWorkspace('/w');
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: true });
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().addMessage(SID, {
      id: 'user-opt-1',
      role: 'user',
      parts: [{ type: 'content', content: [textBlock('review this')] }],
      timestamp: 1,
    });
    sessionStore.getState().setSyncCursor(SID, { epoch: 'ep1', generation: 1, seq: 10 });

    // Replayed user_message_chunk with matching messageId must not create a second bubble
    emitWithSync(
      client,
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'user-opt-1',
        content: textBlock('review this'),
      },
      { epoch: 'ep1', generation: 1, seq: 11 },
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(getMessages()).toHaveLength(1);
    expect(sessionStore.getState().sessions.get(SID)?.syncCursor?.seq).toBe(11);

    // Bridge _acp_sync_cursor notification advances cursor cleanly without retaining unhandled updates
    emitWithSync(
      client,
      { sessionUpdate: '_acp_sync_cursor' },
      { epoch: 'ep1', generation: 1, seq: 12 },
    );
    expect(sessionStore.getState().sessions.get(SID)?.syncCursor?.seq).toBe(12);
    expect(sessionStore.getState().sessions.get(SID)?.protocolUpdates.size).toBe(0);

    provider.destroy();
  });

  it('does not advance syncCursor from stray broadcast before session is loaded even when cached messages exist', async () => {
    const { provider, client } = await makeProvider();
    // Simulate IndexedDB hydration before session/list or syncSession has loaded the session
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().addMessage(SID, {
      id: 'cached-1',
      role: 'user',
      parts: [{ type: 'content', content: [textBlock('cached')] }],
      timestamp: 1,
    });
    sessionStore.getState().setSyncCursor(SID, { epoch: 'ep1', generation: 1, seq: 5 });

    emitWithSync(
      client,
      { sessionUpdate: 'usage_update', size: 100, used: 20, _meta: null },
      { epoch: 'ep1', generation: 1, seq: 99 },
    );
    expect(sessionStore.getState().sessions.get(SID)?.syncCursor?.seq).toBe(5);

    provider.destroy();
  });

  it('buffers incremental syncSession events until RPC resolves and commits them atomically', async () => {
    const { provider, client } = await makeProvider();
    client.listSessions.mockResolvedValue({
      sessions: [{ sessionId: SID, cwd: '/w', title: null, updatedAt: null }],
      nextCursor: null,
    });
    acpStore.getState().addWorkspace('/w');
    acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: false });
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().addMessage(SID, {
      id: 'u-1',
      role: 'user',
      parts: [{ type: 'content', content: [textBlock('old')] }],
      timestamp: 1,
    });
    sessionStore.getState().setSyncCursor(SID, { epoch: 'ep1', generation: 1, seq: 10 });

    let resolveSync!: (v: Record<string, unknown>) => void;
    const syncRpcPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveSync = resolve;
    });
    const fakeSyncClient = {
      initialization: { _meta: { acpBridge: { epoch: 'ep1', incrementalSync: true } } },
      extMethod: vi.fn().mockReturnValue(syncRpcPromise),
    };

    const syncDone = syncSession(fakeSyncClient as never, SID);
    // Emit multiple tool calls & text chunks while sync RPC is still in flight
    emitWithSync(
      client,
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-sync-1',
        title: 'Run build',
        kind: 'execute',
        status: 'in_progress',
        content: [],
      },
      { epoch: 'ep1', generation: 1, seq: 11 },
    );
    emitWithSync(
      client,
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-sync-1',
        status: 'completed',
      },
      { epoch: 'ep1', generation: 1, seq: 12 },
    );
    emitWithSync(
      client,
      { sessionUpdate: 'agent_message_chunk', content: textBlock('All done!') },
      { epoch: 'ep1', generation: 1, seq: 13 },
    );
    await vi.advanceTimersByTimeAsync(50);

    // Mid-sync: store must NOT have rendered intermediate strobe states yet
    expect(getMessages()).toHaveLength(1);

    // Resolve sync RPC: all buffered events commit atomically
    resolveSync({ ok: true, epoch: 'ep1', generation: 1, seq: 13, replayedCount: 3, activePrompt: false });
    expect(await syncDone).toBe(true);

    const msgs = getMessages();
    expect(msgs.length).toBeGreaterThanOrEqual(2);
    expect(contentText(msgs.length - 1)).toBe('All done!');
    expect(sessionStore.getState().sessions.get(SID)?.pendingToolCalls.get('tc-sync-1')?.status).toBe('completed');
    expect(sessionStore.getState().sessions.get(SID)?.isSyncing).toBe(false);

    provider.destroy();
  });

  it('buffers transcript updates while tab is hidden and drains them in one turn on visibilitychange', async () => {
    const prevDoc = globalThis.document;
    let visState: DocumentVisibilityState = 'hidden';
    const listeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      get visibilityState() {
        return visState;
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(globalThis, 'document', { value: mockDoc, configurable: true });

    try {
      const { provider, client } = await makeProvider();
      acpStore.getState().addWorkspace('/w');
      await vi.runAllTimersAsync();
      acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: true });
      sessionStore.getState().ensureSession(SID);
      sessionStore.getState().setIsStreaming(SID, true);

      emit(client, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-hidden-1',
        title: 'Run tests',
        kind: 'execute',
        status: 'completed',
        content: [],
      });
      emit(client, { sessionUpdate: 'agent_message_chunk', content: textBlock('Background reply') });
      await vi.advanceTimersByTimeAsync(50);

      // Transcript updates stay buffered while hidden
      expect(getMessages()).toHaveLength(0);

      // Lifecycle completion still updates isStreaming immediately so notifications fire
      emit(client, { sessionUpdate: '_acp_prompt_finished', stopReason: 'end_turn' });
      expect(sessionStore.getState().sessions.get(SID)?.isStreaming).toBe(false);

      // Returning to visible tab drains everything synchronously in one turn
      visState = 'visible';
      for (const fn of listeners.get('visibilitychange') ?? []) fn();

      expect(getMessages().length).toBeGreaterThanOrEqual(1);
      expect(contentText(getMessages().length - 1)).toBe('Background reply');
      expect(sessionStore.getState().sessions.get(SID)?.pendingToolCalls.has('tc-hidden-1')).toBe(true);

      provider.destroy();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
  });

  it('does not drop buffered hidden-tab turn updates when a higher-seq config_option_update arrives before tab resume', async () => {
    const prevDoc = globalThis.document;
    let visState: DocumentVisibilityState = 'hidden';
    const listeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      get visibilityState() {
        return visState;
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(globalThis, 'document', { value: mockDoc, configurable: true });

    try {
      const { provider, client } = await makeProvider();
      acpStore.getState().addWorkspace('/w');
      await vi.runAllTimersAsync();
      acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: true });
      sessionStore.getState().ensureSession(SID);
      sessionStore.getState().setSyncCursor(SID, { epoch: 'ep1', generation: 1, seq: 100 });
      sessionStore.getState().setIsStreaming(SID, true);

      // Sequenced transcript updates arrive while tab is hidden
      emitWithSync(
        client,
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-hidden-seq',
          title: 'Build project',
          kind: 'execute',
          status: 'completed',
          content: [],
        },
        { epoch: 'ep1', generation: 1, seq: 101 },
      );
      emitWithSync(
        client,
        { sessionUpdate: 'agent_message_chunk', content: textBlock('Background reply after config update') },
        { epoch: 'ep1', generation: 1, seq: 102 },
      );

      // Prompt completes: bridge broadcasts a higher-seq config_option_update + _acp_prompt_finished
      emitWithSync(
        client,
        {
          sessionUpdate: 'config_option_update',
          configOptions: [{ id: 'model', type: 'select', name: 'Model', currentValue: 'neon', options: [] }],
        },
        { epoch: 'ep1', generation: 1, seq: 103 },
      );
      emit(client, { sessionUpdate: '_acp_prompt_finished', stopReason: 'end_turn' });
      await vi.advanceTimersByTimeAsync(50);

      // Completion notifications still observe isStreaming=false while hidden,
      // and syncCursor must NOT have jumped to 103 ahead of buffered seq 101..102.
      expect(sessionStore.getState().sessions.get(SID)?.isStreaming).toBe(false);
      expect(sessionStore.getState().sessions.get(SID)?.syncCursor?.seq).toBe(100);

      // User returns to the tab: buffered events must apply cleanly without being dropped
      visState = 'visible';
      for (const fn of listeners.get('visibilitychange') ?? []) fn();

      expect(getMessages().length).toBeGreaterThanOrEqual(1);
      expect(contentText(getMessages().length - 1)).toBe('Background reply after config update');
      expect(sessionStore.getState().sessions.get(SID)?.pendingToolCalls.has('tc-hidden-seq')).toBe(true);
      expect(sessionStore.getState().sessions.get(SID)?.syncCursor?.seq).toBe(102);

      provider.destroy();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
  });

  it('applies history replay immediately during isLoadingHistory even when tab is hidden', async () => {
    const prevDoc = globalThis.document;
    const listeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      get visibilityState(): DocumentVisibilityState {
        return 'hidden';
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        listeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(globalThis, 'document', { value: mockDoc, configurable: true });

    try {
      const { provider, client } = await makeProvider();
      acpStore.getState().addWorkspace('/w');
      await vi.runAllTimersAsync();
      acpStore.getState().addSession({ id: SID, cwd: '/w', agentId: 'a1', loaded: false });
      sessionStore.getState().resetSessionForReload(SID, { isLoadingHistory: true });

      emitWithSync(
        client,
        { sessionUpdate: 'agent_message_chunk', content: textBlock('Reloaded in background') },
        { epoch: 'ep1', generation: 2, seq: 55 },
      );
      await vi.advanceTimersByTimeAsync(50);

      // History load completion sets syncCursor=55 and clears isLoadingHistory
      sessionStore.getState().setSyncCursor(SID, { epoch: 'ep1', generation: 2, seq: 55 });
      sessionStore.getState().setIsLoadingHistory(SID, false);

      expect(getMessages().length).toBe(1);
      expect(contentText(0)).toBe('Reloaded in background');

      provider.destroy();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
  });

  it('does not drop lower-seq user messages or tool calls when high-seq metadata arrives first during isLoadingHistory', async () => {
    const { provider, client } = await makeProvider();
    sessionStore.getState().resetSessionForReload(SID, { isLoadingHistory: true });

    // Latest metadata (seq=1807) arrives before earlier tail round updates (seq=1714, 1717)
    emitWithSync(
      client,
      { sessionUpdate: 'usage_update', size: 100000, used: 50000, _meta: null },
      { epoch: 'ep1', generation: 1, seq: 1807 },
    );
    emitWithSync(
      client,
      {
        sessionUpdate: 'user_message_chunk',
        messageId: 'user-last',
        content: textBlock('试试这几项。'),
      },
      { epoch: 'ep1', generation: 1, seq: 1714 },
    );
    emitWithSync(
      client,
      {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-after-user',
        title: 'Run update_steps',
        kind: 'other',
        status: 'completed',
        content: [],
      },
      { epoch: 'ep1', generation: 1, seq: 1717 },
    );
    await vi.advanceTimersByTimeAsync(20);

    // syncCursor must not advance mid-history-load, and user + tool call must both be preserved
    expect(sessionStore.getState().sessions.get(SID)?.syncCursor).toBeNull();
    const msgs = getMessages();
    expect(msgs.some((m) => m.role === 'user' && m.id === 'user-last')).toBe(true);
    expect(sessionStore.getState().sessions.get(SID)?.pendingToolCalls.has('tc-after-user')).toBe(true);

    provider.destroy();
  });

  it('lists sessions for pre-seeded workspaces on connect and prioritizes the active session workspace first', async () => {
    acpStore.getState().addWorkspace('/w1');
    acpStore.getState().addWorkspace('/w2');
    acpStore.getState().addSession({ id: 's-active', cwd: '/w2', agentId: 'a1', loaded: false });
    acpStore.getState().setActiveSession('s-active');

    const { provider, client } = await makeProvider();

    expect(client.listSessions).toHaveBeenCalledTimes(2);
    expect(client.listSessions.mock.calls[0]).toEqual([undefined, '/w2']);
    expect(client.listSessions.mock.calls[1]).toEqual([undefined, '/w1']);

    provider.destroy();
  });

  it('buffers orphan tool_call_update during tail history load so earlier prepended rounds settle', async () => {
    const { provider, client } = await makeProvider();
    sessionStore.getState().resetSessionForReload(SID, { isLoadingHistory: true });

    // Tail round 508 contains only the closing `tool_call_update` for a command started in round 507.
    emitWithSync(
      client,
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_507',
        status: 'completed',
      },
      { epoch: 'ep1', generation: 1, seq: 10 },
    );
    await vi.advanceTimersByTimeAsync(20);

    sessionStore.getState().setWindowedHistoryMeta(SID, { turnIndex: [], loadedFromRound: 508 });
    sessionStore.getState().setIsLoadingHistory(SID, false);

    // Prepending round 507 with `in_progress` tool call must be healed to `completed`.
    sessionStore.getState().prependHistoricalMessages(
      SID,
      [
        {
          id: 'hist-r507-tc',
          role: 'agent',
          timestamp: 0,
          parts: [
            {
              type: 'tool_calls',
              toolCalls: [
                {
                  toolCallId: 'call_507',
                  title: 'Build LLVM',
                  kind: 'execute',
                  status: 'in_progress',
                  content: [],
                },
              ],
            },
          ],
        },
      ],
      507,
    );

    const sess = sessionStore.getState().sessions.get(SID)!;
    expect(sess.pendingToolCalls.get('call_507')?.status).toBe('completed');
    expect(sess.orphanedToolCallUpdates.size).toBe(0);

    provider.destroy();
  });
});
