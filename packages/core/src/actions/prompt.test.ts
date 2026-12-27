import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  sendPrompt,
  cancelPrompt,
  queuePrompt,
  dequeuePrompt,
  dequeuePromptsFrom,
  steerPrompt,
  resumeQueuedPrompts,
  interruptPendingSteers,
  setQueueFlushMode,
  flushQueuedPromptIfIdle,
  rebindQueuedPromptClient,
  rebindAllQueuedPromptClients,
} from './prompt';
import { AcpClient } from '../client/AcpClient';
import { acpStore } from '../store/acpStore';
import { sessionStore } from '../store/sessionStore';
import type { PromptResponse } from '@agentclientprotocol/sdk/unstable';
import type { ContentBlock } from '@agentclientprotocol/sdk';

/** Minimal fake AcpClient — only the surface area that `prompt.ts` touches. */
interface FakePromptClient {
  prompt: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
}

function resetSessionStore(): void {
  setQueueFlushMode('all');
  sessionStore.setState({ sessions: new Map() });
  acpStore.setState({
    agents: new Map(),
    workspaces: new Map(),
    activeSessionId: null,
    pendingAuth: null,
  });
}

const SID = 'sess-1';
const textBlock: ContentBlock = { type: 'text', text: 'hi', _meta: null, annotations: null };

beforeEach(() => {
  resetSessionStore();
});

describe('sendPrompt', () => {
  it('reports matching foreground states at v1 prompt start and completion', async () => {
    let finish!: (result: PromptResponse) => void;
    const client = { prompt: vi.fn(() => new Promise<PromptResponse>((resolve) => { finish = resolve; })), cancel: vi.fn() };
    const result = sendPrompt(client as unknown as Parameters<typeof sendPrompt>[0], SID, [textBlock]);
    expect(sessionStore.getState().sessions.get(SID)).toMatchObject({ isStreaming: true, foregroundState: 'running', foreground: { state: 'running' } });
    finish({ stopReason: 'end_turn' });
    await result;
    expect(sessionStore.getState().sessions.get(SID)).toMatchObject({ isStreaming: false, foregroundState: 'idle', foreground: { state: 'idle' } });
  });
  it('adds a user message, flips streaming on, then off after success', async () => {
    const res: PromptResponse = { stopReason: 'end_turn', usage: null };
    const client: FakePromptClient = { prompt: vi.fn().mockResolvedValue(res), cancel: vi.fn() };

    const streamingSpy = vi.fn();
    const unsub = sessionStore.subscribe((s) => {
      const data = s.sessions.get(SID);
      if (data) streamingSpy(data.isStreaming);
    });

    await sendPrompt(client as unknown as Parameters<typeof sendPrompt>[0], SID, [textBlock]);

    // User message recorded.
    const data = sessionStore.getState().sessions.get(SID)!;
    expect(data.messages).toHaveLength(1);
    expect(data.messages[0].role).toBe('user');
    // prompt was called with the content blocks.
    expect(client.prompt).toHaveBeenCalledWith(SID, [textBlock]);
    // Streaming toggled on then off.
    expect(streamingSpy.mock.calls.map((c) => c[0])).toContain(true);
    expect(data.isStreaming).toBe(false);
    unsub();
  });

  it('sets stopReason on the user message when it is not end_turn', async () => {
    const res: PromptResponse = { stopReason: 'max_tokens', usage: null };
    const client: FakePromptClient = { prompt: vi.fn().mockResolvedValue(res), cancel: vi.fn() };
    await sendPrompt(client as unknown as Parameters<typeof sendPrompt>[0], SID, [textBlock]);
    expect(sessionStore.getState().sessions.get(SID)!.messages[0].stopReason).toBe('max_tokens');
  });

  it('does NOT set stopReason when it is end_turn', async () => {
    const res: PromptResponse = { stopReason: 'end_turn', usage: null };
    const client: FakePromptClient = { prompt: vi.fn().mockResolvedValue(res), cancel: vi.fn() };
    await sendPrompt(client as unknown as Parameters<typeof sendPrompt>[0], SID, [textBlock]);
    expect(sessionStore.getState().sessions.get(SID)!.messages[0].stopReason).toBeUndefined();
  });

  it('restores isStreaming=false and rethrows when client.prompt rejects', async () => {
    const client: FakePromptClient = {
      prompt: vi.fn().mockRejectedValue(new Error('boom')),
      cancel: vi.fn(),
    };
    await expect(
      sendPrompt(client as unknown as Parameters<typeof sendPrompt>[0], SID, [textBlock]),
    ).rejects.toThrow('boom');
    expect(sessionStore.getState().sessions.get(SID)!.isStreaming).toBe(false);
    // User message was still added before the call.
    expect(sessionStore.getState().sessions.get(SID)!.messages).toHaveLength(1);
  });

  it('returns the PromptResponse from the client', async () => {
    const res: PromptResponse = { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } };
    const client: FakePromptClient = { prompt: vi.fn().mockResolvedValue(res), cancel: vi.fn() };
    const out = await sendPrompt(client as unknown as Parameters<typeof sendPrompt>[0], SID, [textBlock]);
    expect(out).toBe(res);
  });
});

describe('cancelPrompt', () => {
  it('forwards cancel to the client', async () => {
    const client: FakePromptClient = { prompt: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined) };
    await cancelPrompt(client as unknown as Parameters<typeof cancelPrompt>[0], SID);
    expect(client.cancel).toHaveBeenCalledWith(SID);
  });
});

describe('v2 receipt submissions', () => {
  function makeClient() {
    const abort = new AbortController();
    return { protocolVersion: 2, signal: abort.signal, abort, prompt: vi.fn(), cancel: vi.fn() };
  }

  it('returns acceptance without creating a history entry or changing foreground activity', async () => {
    const client = makeClient();
    client.prompt.mockResolvedValue({ messageId: 'm1' });
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().setForegroundState(SID, 'running');
    await expect(sendPrompt(client as never, SID, [textBlock])).resolves.toEqual({ messageId: 'm1' });
    const data = sessionStore.getState().sessions.get(SID)!;
    expect(data.messages).toEqual([]);
    expect(data.foregroundState).toBe('running');
    expect([...data.submissions.values()][0].state).toEqual({ status: 'accepted', receipt: { messageId: 'm1' }, echoed: false });
  });

  it('matches an echo received before acceptance by ID, not text', async () => {
    const client = makeClient();
    client.prompt.mockImplementation(async () => {
      sessionStore.getState().addMessage(SID, { id: 'local', protocolMessageId: 'm1', role: 'user', parts: [], timestamp: 0 });
      return { messageId: 'm1' };
    });
    await sendPrompt(client as never, SID, [textBlock]);
    expect([...sessionStore.getState().sessions.get(SID)!.submissions.values()][0].state).toMatchObject({ status: 'accepted', echoed: true });
  });

  it('allows overlapping v2 submissions while running instead of putting them in the local FIFO', async () => {
    const client = makeClient();
    let acceptFirst!: (value: { messageId: string }) => void;
    client.prompt.mockImplementationOnce(() => new Promise((resolve) => { acceptFirst = resolve; })).mockResolvedValueOnce({ messageId: 'm2' });
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().setForegroundState(SID, 'running');
    const first = queuePrompt(client as never, SID, [textBlock]);
    await expect(queuePrompt(client as never, SID, [textBlock])).resolves.toEqual({ messageId: 'm2' });
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(sessionStore.getState().sessions.get(SID)?.queuedMessages).toHaveLength(0);
    acceptFirst({ messageId: 'm1' });
    await first;
    expect([...sessionStore.getState().sessions.get(SID)!.submissions.values()].map(({ state }) => state)).toMatchObject([
      { status: 'accepted', receipt: { messageId: 'm1' } }, { status: 'accepted', receipt: { messageId: 'm2' } },
    ]);
  });

  it('leaves reported activity unchanged on a rejected submission', async () => {
    const client = makeClient();
    client.prompt.mockRejectedValue(new Error('rejected'));
    sessionStore.getState().ensureSession(SID);
    sessionStore.getState().setForegroundState(SID, 'requires_action');
    await expect(sendPrompt(client as never, SID, [textBlock])).rejects.toThrow('rejected');
    const data = sessionStore.getState().sessions.get(SID)!;
    expect(data.foregroundState).toBe('requires_action');
    expect([...data.submissions.values()][0].state).toEqual({ status: 'failed', error: 'rejected' });
  });

  it('does not infer running from a pending submission or success from a lost connection', async () => {
    const client = makeClient();
    client.prompt.mockImplementation(() => new Promise((_resolve, reject) => {
      client.signal.addEventListener('abort', () => reject(new Error('closed')), { once: true });
    }));
    const result = sendPrompt(client as never, SID, [textBlock]);
    expect(sessionStore.getState().sessions.get(SID)?.isStreaming).toBe(false);
    client.abort.abort();
    await expect(result).rejects.toThrow('closed');
    const data = sessionStore.getState().sessions.get(SID)!;
    expect([...data.submissions.values()][0].state).toEqual({ status: 'disconnected' });
    expect(data.foregroundState).toBe('unconfirmed');
  });

  it('retains a confirmed receipt when disconnect happens before the user echo', async () => {
    const client = makeClient();
    client.prompt.mockResolvedValue({ messageId: 'm1' });
    await sendPrompt(client as never, SID, [textBlock]);
    client.abort.abort();
    expect([...sessionStore.getState().sessions.get(SID)!.submissions.values()][0].state).toEqual({ status: 'disconnected', receipt: { messageId: 'm1' } });
    expect(client.prompt).toHaveBeenCalledTimes(1);
  });

  it('still tracks an earlier outstanding receipt after the latest failure is dismissed', async () => {
    const client = makeClient();
    client.prompt.mockResolvedValueOnce({ messageId: 'm1' }).mockRejectedValueOnce(new Error('rejected'));
    await sendPrompt(client as never, SID, [textBlock]);
    await expect(sendPrompt(client as never, SID, [textBlock])).rejects.toThrow('rejected');
    const store = sessionStore.getState();
    const failed = [...store.sessions.get(SID)!.submissions.values()].find(({ state }) => state.status === 'failed')!;
    store.dismissSubmission(SID, failed.id);
    client.abort.abort();
    expect([...sessionStore.getState().sessions.get(SID)!.submissions.values()][0].state).toEqual({ status: 'disconnected', receipt: { messageId: 'm1' } });
  });

  it('does not modify a reset session when an old response arrives', async () => {
    const client = makeClient();
    let accept!: (value: { messageId: string }) => void;
    client.prompt.mockImplementation(() => new Promise((resolve) => { accept = resolve; }));
    const result = sendPrompt(client as never, SID, [textBlock]);
    sessionStore.getState().resetSession(SID);
    accept({ messageId: 'm1' });
    await result;
    expect(sessionStore.getState().sessions.get(SID)?.submissions.size).toBe(0);
    expect(sessionStore.getState().sessions.get(SID)?.foregroundState).toBe('idle');
  });
});

// ---------------------------------------------------------------------------
// queuePrompt
// ---------------------------------------------------------------------------

type QueueClient = Parameters<typeof queuePrompt>[0];

function makeDeferredClient() {
  const res: PromptResponse = { stopReason: 'end_turn', usage: null };
  let resolveCurrent: ((value: PromptResponse) => void) | null = null;
  const prompt = vi.fn(
    () =>
      new Promise<PromptResponse>((resolve) => {
        resolveCurrent = resolve;
      }),
  );
  return {
    prompt,
    cancel: vi.fn(),
    /** Resolve the in-flight prompt call (ending the current turn). */
    finishTurn: () => resolveCurrent?.(res),
  };
}

async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

describe('queuePrompt', () => {
  const sid = 'queue-sess';

  it('sends immediately when the session is idle', async () => {
    const client = makeDeferredClient();
    const promise = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    client.finishTurn();
    await promise;
    expect(client.prompt).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);
  });

  it('queues while streaming and flushes after the turn ends', async () => {
    const client = makeDeferredClient();
    // Start a turn so isStreaming=true.
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.isStreaming).toBe(true);

    // Second prompt lands in the queue instead of being sent.
    const secondBlock: ContentBlock = { type: 'text', text: 'queued', _meta: null, annotations: null };
    await queuePrompt(client as unknown as QueueClient, sid, [secondBlock]);
    expect(client.prompt).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);

    // End the first turn — the queued prompt is sent automatically.
    client.finishTurn();
    await first;
    await flushMicrotasks();
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt).toHaveBeenLastCalledWith(sid, [secondBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);
    client.finishTurn();
    await flushMicrotasks();
  });

  it('merges all queued messages into one prompt by default (flush mode = all)', async () => {
    const client = makeDeferredClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const block2: ContentBlock = { type: 'text', text: 'q2', _meta: null, annotations: null };
    const block3: ContentBlock = { type: 'text', text: 'q3', _meta: null, annotations: null };
    await queuePrompt(client as unknown as QueueClient, sid, [block2]);
    await queuePrompt(client as unknown as QueueClient, sid, [block3]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(2);

    client.finishTurn();
    await first;
    await flushMicrotasks();
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt).toHaveBeenNthCalledWith(2, sid, [
      { type: 'text', text: 'q2\n\nq3', _meta: null, annotations: null },
    ]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);
    client.finishTurn();
    await flushMicrotasks();
  });

  it('flushes multiple queued messages in FIFO order when flush mode is one-by-one', async () => {
    setQueueFlushMode('one-by-one');
    const client = makeDeferredClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const block2: ContentBlock = { type: 'text', text: 'q2', _meta: null, annotations: null };
    const block3: ContentBlock = { type: 'text', text: 'q3', _meta: null, annotations: null };
    await queuePrompt(client as unknown as QueueClient, sid, [block2]);
    await queuePrompt(client as unknown as QueueClient, sid, [block3]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(2);

    client.finishTurn();
    await first;
    await flushMicrotasks();
    expect(client.prompt).toHaveBeenNthCalledWith(2, sid, [block2]);

    client.finishTurn();
    await flushMicrotasks();
    expect(client.prompt).toHaveBeenNthCalledWith(3, sid, [block3]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);
    client.finishTurn();
    await flushMicrotasks();
  });

  it('dequeuePromptsFrom withdraws target item and all following items while keeping earlier ones', async () => {
    const client = makeDeferredClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const b1: ContentBlock = { type: 'text', text: 'one', _meta: null, annotations: null };
    const b2: ContentBlock = { type: 'text', text: 'two', _meta: null, annotations: null };
    const b3: ContentBlock = { type: 'text', text: 'three', _meta: null, annotations: null };
    await queuePrompt(client as unknown as QueueClient, sid, [b1]);
    await queuePrompt(client as unknown as QueueClient, sid, [b2]);
    await queuePrompt(client as unknown as QueueClient, sid, [b3]);

    const secondId = sessionStore.getState().sessions.get(sid)!.queuedMessages[1].id;
    const withdrawn = dequeuePromptsFrom(sid, secondId);
    expect(withdrawn.map((m) => (m.content[0] as { text: string }).text)).toEqual(['two', 'three']);
    expect(
      sessionStore.getState().sessions.get(sid)!.queuedMessages.map((m) => (m.content[0] as { text: string }).text),
    ).toEqual(['one']);

    client.finishTurn();
    await first;
    await flushMicrotasks();
    client.finishTurn();
    await flushMicrotasks();
  });

  it('cancelPrompt pauses queued messages until resumeQueuedPrompts is called', async () => {
    const client = makeDeferredClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const q1: ContentBlock = { type: 'text', text: 'after cancel', _meta: null, annotations: null };
    await queuePrompt(client as unknown as QueueClient, sid, [q1]);

    await cancelPrompt(client as unknown as QueueClient, sid);
    expect(sessionStore.getState().sessions.get(sid)!.queuePaused).toBe(true);

    client.finishTurn();
    await first;
    await flushMicrotasks();
    // Must NOT auto-send after explicit cancel
    expect(client.prompt).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);

    resumeQueuedPrompts(client as unknown as QueueClient, sid);
    await flushMicrotasks();
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt).toHaveBeenNthCalledWith(2, sid, [q1]);
    client.finishTurn();
    await flushMicrotasks();
  });

  it('dequeuePrompt removes a queued message so it is never sent', async () => {
    const client = makeDeferredClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    await queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const queuedId = sessionStore.getState().sessions.get(sid)!.queuedMessages[0].id;

    dequeuePrompt(sid, queuedId);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);

    client.finishTurn();
    await first;
    await flushMicrotasks();
    expect(client.prompt).toHaveBeenCalledTimes(1);
  });

  it('does not flush after the session is removed', async () => {
    const client = makeDeferredClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    await queuePrompt(client as unknown as QueueClient, sid, [textBlock]);

    sessionStore.getState().removeSession(sid);
    client.finishTurn();
    await first;
    await flushMicrotasks();
    expect(client.prompt).toHaveBeenCalledTimes(1);
  });

  it('rebindQueuedPromptClient flushes queued messages over the rebound new client after streaming finishes', async () => {
    const oldAbort = new AbortController();
    const oldClient = { ...makeDeferredClient(), signal: oldAbort.signal };
    const newAbort = new AbortController();
    const newClient = { ...makeDeferredClient(), signal: newAbort.signal };

    const first = queuePrompt(oldClient as unknown as QueueClient, sid, [textBlock]);
    const queuedBlock: ContentBlock = { type: 'text', text: 'after reconnect', _meta: null, annotations: null };
    await queuePrompt(oldClient as unknown as QueueClient, sid, [queuedBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);

    // Simulate WebSocket disconnect (old client aborted) and reconnect with a new live client
    oldAbort.abort();
    rebindQueuedPromptClient(sid, newClient as unknown as QueueClient);

    // End the active turn — must flush over newClient, NOT dead oldClient
    oldClient.finishTurn();
    await first;
    await flushMicrotasks();

    expect(oldClient.prompt).toHaveBeenCalledTimes(1);
    expect(newClient.prompt).toHaveBeenCalledTimes(1);
    expect(newClient.prompt).toHaveBeenCalledWith(sid, [queuedBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);

    newClient.finishTurn();
    await flushMicrotasks();
  });

  it('rebindAllQueuedPromptClients rebinds sessions by owning agentId and flushes only via flushQueuedPromptIfIdle', async () => {
    acpStore.getState().addWorkspace('/w');
    acpStore.getState().addSession({ id: sid, cwd: '/w', agentId: 'a1', loaded: true });

    const oldAbort = new AbortController();
    const oldClient = { ...makeDeferredClient(), signal: oldAbort.signal };
    const newAbort = new AbortController();
    const newClient = { ...makeDeferredClient(), signal: newAbort.signal };

    const first = queuePrompt(oldClient as unknown as QueueClient, sid, [textBlock]);
    const queuedBlock: ContentBlock = { type: 'text', text: 'after reload idle', _meta: null, annotations: null };
    await queuePrompt(oldClient as unknown as QueueClient, sid, [queuedBlock]);

    // Disconnect old client & end turn while aborted — message stays queued
    oldAbort.abort();
    oldClient.finishTurn();
    await first;
    await flushMicrotasks();
    expect(oldClient.prompt).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);

    // Rebind all queued prompt clients via agent lookup
    rebindAllQueuedPromptClients((agentId) => (agentId === 'a1' ? (newClient as unknown as QueueClient) : undefined));

    // Toggling isLoadingHistory true -> false alone (e.g. failed loadSession) must NOT flush
    sessionStore.getState().resetSessionForReload(sid, { isLoadingHistory: true });
    expect(newClient.prompt).not.toHaveBeenCalled();
    sessionStore.getState().setIsLoadingHistory(sid, false);
    await flushMicrotasks();
    expect(newClient.prompt).not.toHaveBeenCalled();
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);

    // Explicit flushQueuedPromptIfIdle (called in loadSession's success branch) flushes over newClient
    flushQueuedPromptIfIdle(newClient as unknown as QueueClient, sid);
    await flushMicrotasks();

    expect(newClient.prompt).toHaveBeenCalledTimes(1);
    expect(newClient.prompt).toHaveBeenCalledWith(sid, [queuedBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);

    newClient.finishTurn();
    await flushMicrotasks();
  });

  it('does not lose queued prompts when AcpClient.disconnect() runs before reconnect finishes', async () => {
    const realClient = new AcpClient();
    const promptSpy = vi.fn(() => new Promise<PromptResponse>(() => {}));
    // Simulate a live connected AcpClient whose prompt rejects once disconnect() runs
    let rejectInFlight!: (err: Error) => void;
    const inFlightClient = Object.assign(realClient, {
      prompt: vi.fn(
        () =>
          new Promise<PromptResponse>((_resolve, reject) => {
            rejectInFlight = reject;
          }),
      ),
    });

    const first = queuePrompt(inFlightClient, sid, [textBlock]).catch(() => undefined);
    const queuedBlock: ContentBlock = { type: 'text', text: 'must survive disconnect', _meta: null, annotations: null };
    await queuePrompt(inFlightClient, sid, [queuedBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);

    // Disconnect client (nulls internal connection; signal must remain aborted & status disconnected)
    realClient.disconnect();
    expect(realClient.signal?.aborted).toBe(true);
    expect(realClient.status).toBe('disconnected');

    // In-flight prompt rejects and flips isStreaming -> false BEFORE reconnectAgent finishes
    rejectInFlight(new Error('transport closed'));
    await first;
    await flushMicrotasks();

    // Queued prompt must NOT be shifted or sent onto the dead client
    expect(inFlightClient.prompt).toHaveBeenCalledTimes(1);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);
    expect(promptSpy).not.toHaveBeenCalled();

    // Guard also blocks clients with status !== 'connected' even if signal is undefined
    const disconnectedStub = { ...makeDeferredClient(), status: 'disconnected' as const };
    flushQueuedPromptIfIdle(disconnectedStub as unknown as QueueClient, sid);
    await flushMicrotasks();
    expect(disconnectedStub.prompt).not.toHaveBeenCalled();
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(1);
  });
});

describe('steerPrompt', () => {
  const sid = 'steer-sess';

  function makeConcurrentClient() {
    const resolvers: Array<(value: PromptResponse) => void> = [];
    const prompt = vi.fn(
      () =>
        new Promise<PromptResponse>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    return {
      prompt,
      cancel: vi.fn(),
      resolveCall(index: number) {
        resolvers[index]?.({ stopReason: 'end_turn', _meta: null } as PromptResponse);
      },
    };
  }

  it('merges all queued messages with current input and steers without cancelling', async () => {
    const client = makeConcurrentClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const q1: ContentBlock = { type: 'text', text: 'queued one', _meta: null, annotations: null };
    const q2: ContentBlock = { type: 'text', text: 'queued two', _meta: null, annotations: null };
    const draft: ContentBlock = { type: 'text', text: 'draft steer', _meta: null, annotations: null };
    await queuePrompt(client as unknown as QueueClient, sid, [q1]);
    await queuePrompt(client as unknown as QueueClient, sid, [q2]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(2);

    const steered = steerPrompt(client as unknown as QueueClient, sid, [draft]);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt).toHaveBeenNthCalledWith(2, sid, [
      { type: 'text', text: 'queued one\n\nqueued two\n\ndraft steer', _meta: null, annotations: null },
    ]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);
    // While turn is still running, steer is held in pendingSteers instead of cutting the active message
    expect(sessionStore.getState().sessions.get(sid)!.pendingSteers).toHaveLength(1);
    expect(sessionStore.getState().sessions.get(sid)!.messages).toHaveLength(1);

    // When the superseded first prompt resolves while the steer prompt is still pending,
    // isStreaming must remain true until the steer prompt finishes.
    client.resolveCall(0);
    await first;
    await flushMicrotasks();
    expect(sessionStore.getState().sessions.get(sid)!.isStreaming).toBe(true);

    client.resolveCall(1);
    await steered;
    await flushMicrotasks();
    expect(sessionStore.getState().sessions.get(sid)!.isStreaming).toBe(false);
    expect(sessionStore.getState().sessions.get(sid)!.pendingSteers).toHaveLength(0);
    expect(sessionStore.getState().sessions.get(sid)!.messages).toHaveLength(2);
  });

  it('interruptPendingSteers cancels active turn and immediately re-sends cancelled steer once idle', async () => {
    const resolvers: Array<(value: PromptResponse) => void> = [];
    const client = {
      prompt: vi.fn(
        () =>
          new Promise<PromptResponse>((resolve) => {
            resolvers.push(resolve);
          }),
      ),
      cancel: vi.fn(async () => {
        resolvers[0]?.({ stopReason: 'cancelled', _meta: null } as PromptResponse);
        resolvers[1]?.({ stopReason: 'cancelled', _meta: null } as PromptResponse);
      }),
    };

    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const steerBlock: ContentBlock = { type: 'text', text: 'interrupt steer', _meta: null, annotations: null };
    const steered = steerPrompt(client as unknown as QueueClient, sid, [steerBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.pendingSteers).toHaveLength(1);

    const interrupted = interruptPendingSteers(client as unknown as QueueClient, sid);
    await first;
    await steered;
    await flushMicrotasks();

    expect(client.cancel).toHaveBeenCalledWith(sid);
    expect(client.prompt).toHaveBeenCalledTimes(3);
    expect(client.prompt).toHaveBeenNthCalledWith(3, sid, [steerBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.pendingSteers).toHaveLength(0);

    resolvers[2]?.({ stopReason: 'end_turn', _meta: null } as PromptResponse);
    await interrupted;
  });

  it('interruptPendingSteers does NOT double-send when the in-flight steer settles non-cancelled or keeps running', async () => {
    vi.useFakeTimers();
    try {
      const resolvers: Array<(value: PromptResponse) => void> = [];
      const client = {
        prompt: vi.fn(
          () =>
            new Promise<PromptResponse>((resolve) => {
              resolvers.push(resolve);
            }),
        ),
        cancel: vi.fn(async () => {
          // Only prompt #1 is cancelled; steer prompt #2 was already promoted and keeps running
          resolvers[0]?.({ stopReason: 'cancelled', _meta: null } as PromptResponse);
        }),
      };

      const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
      const steerBlock: ContentBlock = { type: 'text', text: 'already promoted', _meta: null, annotations: null };
      const steered = steerPrompt(client as unknown as QueueClient, sid, [steerBlock]);

      const interrupted = interruptPendingSteers(client as unknown as QueueClient, sid);
      await first;
      await vi.advanceTimersByTimeAsync(1600);
      await interrupted;

      // Must NOT send a 3rd duplicate prompt when steer #2 never settled as cancelled
      expect(client.prompt).toHaveBeenCalledTimes(2);

      resolvers[1]?.({ stopReason: 'end_turn', _meta: null } as PromptResponse);
      await steered;
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends queued messages even when current input is empty', async () => {
    const client = makeConcurrentClient();
    const first = queuePrompt(client as unknown as QueueClient, sid, [textBlock]);
    const q1: ContentBlock = { type: 'text', text: 'only queued', _meta: null, annotations: null };
    await queuePrompt(client as unknown as QueueClient, sid, [q1]);

    const steered = steerPrompt(client as unknown as QueueClient, sid, []);
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt).toHaveBeenNthCalledWith(2, sid, [
      { type: 'text', text: 'only queued', _meta: null, annotations: null },
    ]);
    expect(sessionStore.getState().sessions.get(sid)!.queuedMessages).toHaveLength(0);

    client.resolveCall(0);
    client.resolveCall(1);
    await Promise.all([first, steered]);
  });

  it('is a no-op when both queue and current input are empty', async () => {
    const client = makeConcurrentClient();
    sessionStore.getState().ensureSession(sid);
    const res = await steerPrompt(client as unknown as QueueClient, sid, []);
    expect(res).toBeUndefined();
    expect(client.prompt).not.toHaveBeenCalled();
  });

  it('keeps isStreaming true when bridge reports acpActivePromptRemaining', async () => {
    const client = {
      prompt: vi.fn(async () => ({
        stopReason: 'end_turn',
        _meta: { acpActivePromptRemaining: true },
      }) as unknown as PromptResponse),
      cancel: vi.fn(),
    };
    sessionStore.getState().ensureSession(sid);
    await steerPrompt(client as unknown as QueueClient, sid, [textBlock]);
    expect(sessionStore.getState().sessions.get(sid)!.isStreaming).toBe(true);
  });

  it('sendPrompt advances session updatedAt in acpStore immediately', async () => {
    acpStore.getState().addWorkspace('/w-act');
    acpStore.getState().addSession({
      id: 's-act',
      cwd: '/w-act',
      agentId: 'a1',
      loaded: true,
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    const client = {
      prompt: vi.fn(async () => ({ stopReason: 'end_turn' }) as unknown as PromptResponse),
      cancel: vi.fn(),
    };
    await sendPrompt(client as unknown as QueueClient, 's-act', [textBlock]);
    const updatedAt = acpStore.getState().workspaces.get('/w-act')?.sessions.get('s-act')?.updatedAt;
    expect(updatedAt).toBeDefined();
    expect(Date.parse(updatedAt!)).toBeGreaterThan(Date.parse('2020-01-01T00:00:00.000Z'));
  });
});
