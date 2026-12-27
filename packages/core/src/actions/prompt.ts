import type { SessionId, ContentBlock, PromptResult, QueueFlushMode, PendingSteerMessage } from '../types';
import type { AcpClient } from '../client/AcpClient';
import { acpStore, findWorkspaceBySession } from '../store/acpStore';
import { sessionStore } from '../store/sessionStore';
import type { Message, QueuedMessage } from '../types';
import { generateId } from '../utils/id';

let currentQueueFlushMode: QueueFlushMode = 'all';

export function setQueueFlushMode(mode: QueueFlushMode): void {
  currentQueueFlushMode = mode;
}

export function getQueueFlushMode(): QueueFlushMode {
  return currentQueueFlushMode;
}

interface PendingSteerFlight {
  steerId: string;
  content: ContentBlock[];
  promise: Promise<{ cancelled: boolean }>;
}

const pendingSteerFlights = new Map<SessionId, PendingSteerFlight[]>();
const interruptingSteerIds = new Set<string>();
const activeInterruptSessions = new Set<SessionId>();

function trackSteerFlight(sessionId: SessionId, flight: PendingSteerFlight): void {
  const list = pendingSteerFlights.get(sessionId) ?? [];
  list.push(flight);
  pendingSteerFlights.set(sessionId, list);
}

function untrackSteerFlight(sessionId: SessionId, steerId: string): void {
  const list = pendingSteerFlights.get(sessionId);
  if (!list) return;
  const next = list.filter((f) => f.steerId !== steerId);
  if (next.length === 0) pendingSteerFlights.delete(sessionId);
  else pendingSteerFlights.set(sessionId, next);
}

function isCancelledPromptOutcome(res: PromptResult | undefined): boolean {
  return Boolean(
    res &&
      typeof res === 'object' &&
      'stopReason' in res &&
      res.stopReason === 'cancelled',
  );
}

function isCancelledPromptError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === -32800,
  );
}

const observedConnections = new WeakMap<AbortSignal, Map<SessionId, Set<string>>>();

function observeDisconnect(signal: AbortSignal, sessionId: SessionId, submissionId: string): void {
  let sessions = observedConnections.get(signal);
  if (!sessions) {
    const observed = new Map<SessionId, Set<string>>();
    signal.addEventListener('abort', () => {
      const store = sessionStore.getState();
      for (const [id, ids] of observed) {
        store.disconnectSubmissions(id, ids);
      }
    }, { once: true });
    observedConnections.set(signal, observed);
    sessions = observed;
  }
  const submissions = sessionStore.getState().sessions.get(sessionId)?.submissions;
  const ids = new Set([...(sessions.get(sessionId) ?? [])].filter((id) => submissions?.has(id)));
  ids.add(submissionId);
  sessions.set(sessionId, ids);
}

export async function sendPrompt(
  client: AcpClient,
  sessionId: SessionId,
  contentBlocks: ContentBlock[],
  options?: { deferUserMessage?: boolean },
): Promise<PromptResult> {
  const existingSub = flushSubscriptions.get(sessionId);
  if (existingSub) {
    existingSub.client = client;
  }
  const store = sessionStore.getState();
  store.ensureSession(sessionId);
  const preSession = sessionStore.getState().sessions.get(sessionId);
  const wasStreaming = preSession?.isStreaming ?? false;
  const id = generateId('submission');
  const v2 = client.protocolVersion === 2;
  store.addSubmission(sessionId, { id, content: contentBlocks, state: { status: 'pending' } });
  if (!wasStreaming) {
    acpStore.getState().updateSession(sessionId, { updatedAt: new Date().toISOString() });
  }
  const signal = client.signal;
  if (v2 && signal && !signal.aborted) observeDisconnect(signal, sessionId, id);

  // v2 agents acknowledge the user message through a `user_message` update
  // with the canonical agent-owned messageId. In v1 the request has no such
  // update, so retain the local optimistic message — or, for mid-turn steer
  // prompts (`deferUserMessage: true`), hold it in `pendingSteers` until the
  // next model step commits it cleanly into `messages`.
  let pendingSteerId: string | null = null;
  let clientMessageId: string | null = null;
  const steerFlightBox: { resolve?: (outcome: { cancelled: boolean }) => void } = {};
  if (!v2) {
    if (options?.deferUserMessage && wasStreaming) {
      pendingSteerId = generateId('steer');
      clientMessageId = pendingSteerId;
      const activeToolCallIdsAtSend: string[] = [];
      if (preSession) {
        for (const [tcId, tc] of preSession.pendingToolCalls) {
          if (tc.status === 'pending' || tc.status === 'in_progress') {
            activeToolCallIdsAtSend.push(tcId);
          }
        }
      }
      const pendingSteer: PendingSteerMessage = {
        id: pendingSteerId,
        content: contentBlocks,
        sentAt: Date.now(),
        activeToolCallIdsAtSend,
      };
      store.addPendingSteer(sessionId, pendingSteer);
      const flightPromise = new Promise<{ cancelled: boolean }>((resolve) => {
        steerFlightBox.resolve = resolve;
      });
      trackSteerFlight(sessionId, {
        steerId: pendingSteerId,
        content: contentBlocks,
        promise: flightPromise,
      });
    } else {
      clientMessageId = generateId('user');
      const userMsg: Message = {
        id: clientMessageId,
        role: 'user',
        parts: [{ type: 'content', content: contentBlocks }],
        timestamp: Date.now(),
      };
      store.addMessage(sessionId, userMsg);
    }
  }

  if (!v2) store.setIsStreaming(sessionId, true);

  let activePromptRemaining = false;
  let promptCancelled = false;
  try {
    const supportsBridgeSync =
      (
        client.initialization?._meta as
          | { acpBridge?: { incrementalSync?: unknown } }
          | null
          | undefined
      )?.acpBridge?.incrementalSync === true;
    const res =
      supportsBridgeSync && clientMessageId
        ? await client.prompt(sessionId, contentBlocks, { acpClientMessageId: clientMessageId })
        : await client.prompt(sessionId, contentBlocks);
    promptCancelled = isCancelledPromptOutcome(res);
    if (
      res &&
      typeof res === 'object' &&
      '_meta' in res &&
      res._meta &&
      typeof res._meta === 'object' &&
      (res._meta as Record<string, unknown>).acpActivePromptRemaining === true
    ) {
      activePromptRemaining = true;
    }
    if ('messageId' in res) {
      store.settleSubmission(sessionId, id, { status: 'accepted', receipt: res, echoed: false });
    } else {
      store.settleSubmission(sessionId, id, { status: 'completed', response: res });
    }
    if (!v2 && 'stopReason' in res && res.stopReason && res.stopReason !== 'end_turn') {
      store.setStopReason(sessionId, res.stopReason);
    }
    return res;
  } catch (error) {
    promptCancelled = isCancelledPromptError(error);
    if (v2 && signal?.aborted) store.settleSubmission(sessionId, id, { status: 'disconnected' });
    else if (v2 && error && typeof error === 'object' && 'code' in error && error.code === -32800) store.settleSubmission(sessionId, id, { status: 'cancelled' });
    else store.settleSubmission(sessionId, id, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    if (pendingSteerId) {
      untrackSteerFlight(sessionId, pendingSteerId);
      const beingInterrupted = interruptingSteerIds.has(pendingSteerId);
      if (beingInterrupted && promptCancelled) {
        // Explicit interrupt cancelled the in-flight steer; drop the stale buffer
        // entry cleanly so `interruptPendingSteers` can re-send it fresh.
        store.removePendingSteer(sessionId, pendingSteerId);
      } else {
        // Guarantee any uncommitted steer enters `messages` once its prompt settles.
        const stillPending = sessionStore
          .getState()
          .sessions.get(sessionId)
          ?.pendingSteers.some((st) => st.id === pendingSteerId);
        if (stillPending) {
          store.commitPendingSteers(sessionId);
        }
      }
      steerFlightBox.resolve?.({ cancelled: promptCancelled });
    }
    const sessionData = sessionStore.getState().sessions.get(sessionId);
    if (!v2 && sessionData?.submissions.has(id)) {
      const hasOtherPending = [...sessionData.submissions.values()].some(
        (submission) => submission.id !== id && submission.state.status === 'pending',
      );
      if (!hasOtherPending && !activePromptRemaining) {
        store.setIsStreaming(sessionId, false);
      }
    }
  }
}

export async function cancelPrompt(
  client: AcpClient,
  sessionId: SessionId,
  options?: { pauseQueue?: boolean },
): Promise<void> {
  if (options?.pauseQueue !== false) {
    const data = sessionStore.getState().sessions.get(sessionId);
    if (data && data.queuedMessages.length > 0) {
      sessionStore.getState().setQueuePaused(sessionId, true);
    }
  }
  await client.cancel(sessionId);
}

// ---------------------------------------------------------------------------
// Prompt queue — FIFO of prompts submitted while the agent is streaming.
// ---------------------------------------------------------------------------

interface FlushSubscriptionEntry {
  client: AcpClient;
  unsub: () => void;
}

/** Per-session flush subscription with a mutable client box so reconnects can rebind in-place. */
const flushSubscriptions = new Map<SessionId, FlushSubscriptionEntry>();

function isClientReadyForFlush(client: AcpClient): boolean {
  return (
    !client.signal?.aborted &&
    (!('status' in client) || client.status === undefined || client.status === 'connected')
  );
}

function dispatchQueuedBatch(client: AcpClient, sessionId: SessionId): void {
  const store = sessionStore.getState();
  const data = store.sessions.get(sessionId);
  if (!data || data.queuedMessages.length === 0 || data.queuePaused) return;
  if (activeInterruptSessions.has(sessionId)) return;

  if (currentQueueFlushMode === 'all') {
    const drained = store.drainQueuedMessages(sessionId);
    const merged = mergePromptBlockGroups(drained.map((q) => q.content));
    if (merged.length > 0) {
      void sendPrompt(client, sessionId, merged).catch((err) => {
        console.error('[prompt-queue] Failed to send queued batch:', err);
      });
    }
  } else {
    const next = store.shiftQueuedMessage(sessionId);
    if (next) {
      void sendPrompt(client, sessionId, next.content).catch((err) => {
        console.error('[prompt-queue] Failed to send queued prompt:', err);
      });
    }
  }
}

function ensureFlushSubscription(client: AcpClient, sessionId: SessionId): void {
  const existing = flushSubscriptions.get(sessionId);
  if (existing) {
    existing.client = client;
    return;
  }

  const initial = sessionStore.getState().sessions.get(sessionId);
  let wasStreaming = initial?.isStreaming ?? false;

  const entry: FlushSubscriptionEntry = {
    client,
    unsub: () => {},
  };

  const unsub = sessionStore.subscribe((state) => {
    const data = state.sessions.get(sessionId);
    if (!data) {
      // Session removed — stop watching.
      flushSubscriptions.delete(sessionId);
      unsub();
      return;
    }

    const isStreaming = data.isStreaming;
    const isLoadingHistory = data.isLoadingHistory;
    const turnEnded = wasStreaming && !isStreaming && !isLoadingHistory;
    // Update BEFORE flushing: both shiftQueuedMessage and sendPrompt re-enter
    // this subscriber synchronously, and stale edge flags would satisfy the
    // condition again, draining the whole queue recursively.
    wasStreaming = isStreaming;

    const activeClient = entry.client;
    if (
      turnEnded &&
      !data.queuePaused &&
      !activeInterruptSessions.has(sessionId) &&
      isClientReadyForFlush(activeClient) &&
      data.queuedMessages.length > 0
    ) {
      dispatchQueuedBatch(activeClient, sessionId);
    }
  });

  entry.unsub = unsub;
  flushSubscriptions.set(sessionId, entry);
}

/**
 * Flush queued prompt(s) for `sessionId` if the session is currently idle,
 * unpaused, and `client` is live/connected. Called explicitly by `loadSession`
 * ONLY in its success branch (after flushing chunk batchers and clearing
 * `isLoadingHistory`) so a failed `loadSession` never shifts queued prompts.
 */
export function flushQueuedPromptIfIdle(client: AcpClient, sessionId: SessionId): void {
  if (client.protocolVersion === 2) return;
  const data = sessionStore.getState().sessions.get(sessionId);
  if (!data || data.queuedMessages.length === 0) return;
  if (typeof client.prompt !== 'function') return;

  // Bind/update the flush subscription to this client even if the session is
  // currently streaming (e.g. active turn resumed across reload) so the queue
  // will flush when the active turn ends.
  ensureFlushSubscription(client, sessionId);

  if (data.isStreaming || data.isLoadingHistory || data.queuePaused) return;
  if (!isClientReadyForFlush(client)) return;

  dispatchQueuedBatch(client, sessionId);
}

/**
 * Rebind a session's queued-prompt flush subscription to a new live `AcpClient`
 * (e.g. after WebSocket reconnect) so queued prompts flush over the live client
 * rather than being pinned to a dead/aborted connection.
 */
export function rebindQueuedPromptClient(sessionId: SessionId, client: AcpClient): void {
  const existing = flushSubscriptions.get(sessionId);
  if (existing) {
    existing.client = client;
    return;
  }
  const data = sessionStore.getState().sessions.get(sessionId);
  if (data && data.queuedMessages.length > 0) {
    ensureFlushSubscription(client, sessionId);
  }
}

/**
 * Rebind every session with queued messages (or an active flush subscription)
 * to its owning agent's current live `AcpClient`.
 */
export function rebindAllQueuedPromptClients(
  getClient: (agentId: string) => AcpClient | null | undefined,
): void {
  const { workspaces } = acpStore.getState();
  const { sessions } = sessionStore.getState();

  const candidateIds = new Set<SessionId>();
  for (const [sid, data] of sessions) {
    if (data.queuedMessages.length > 0) {
      candidateIds.add(sid);
    }
  }
  for (const sid of flushSubscriptions.keys()) {
    candidateIds.add(sid);
  }

  for (const sid of candidateIds) {
    const cwd = findWorkspaceBySession(workspaces, sid);
    if (!cwd) continue;
    const agentId = workspaces.get(cwd)?.sessions.get(sid)?.agentId;
    if (!agentId) continue;
    const client = getClient(agentId);
    if (!client) continue;
    rebindQueuedPromptClient(sid, client);
  }
}

export async function queuePrompt(client: AcpClient, sessionId: SessionId, contentBlocks: ContentBlock[]): Promise<PromptResult | undefined> {
  // V2 inserts or holds concurrent submissions itself. Its receipt is not a
  // turn boundary and must never drive the legacy local FIFO.
  if (client.protocolVersion === 2) return sendPrompt(client, sessionId, contentBlocks);
  const data = sessionStore.getState().sessions.get(sessionId);
  if (!data || !data.isStreaming) {
    // User explicitly sent a new message while idle — clear any paused state and
    // merge/send along with paused queued items if present? No, if idle and queue
    // was paused, append or send directly; clearing pause lets normal flow resume.
    if (data?.queuePaused && data.queuedMessages.length > 0) {
      sessionStore.getState().setQueuePaused(sessionId, false);
    }
    return sendPrompt(client, sessionId, contentBlocks);
  }

  const queued: QueuedMessage = {
    id: generateId('queued'),
    content: contentBlocks,
    queuedAt: Date.now(),
  };
  sessionStore.getState().enqueueMessage(sessionId, queued);
  ensureFlushSubscription(client, sessionId);
  return undefined;
}

export function dequeuePrompt(sessionId: SessionId, queuedId: string): void {
  sessionStore.getState().dequeueMessage(sessionId, queuedId);
}

/**
 * Withdraw the target queued message AND every queued message after it so the
 * user can edit them in the composer without breaking chronological order.
 */
export function dequeuePromptsFrom(sessionId: SessionId, queuedId: string): QueuedMessage[] {
  return sessionStore.getState().dequeueMessagesFrom(sessionId, queuedId);
}

/** Resume a paused queue (e.g. paused by manual Stop/Esc) and flush if idle. */
export function resumeQueuedPrompts(client: AcpClient, sessionId: SessionId): void {
  sessionStore.getState().setQueuePaused(sessionId, false);
  flushQueuedPromptIfIdle(client, sessionId);
}

function mergePromptBlockGroups(groups: ContentBlock[][]): ContentBlock[] {
  const nonText: ContentBlock[] = [];
  const textParts: string[] = [];
  for (const group of groups) {
    for (const block of group) {
      if (block.type === 'text') {
        const trimmed = block.text.trim();
        if (trimmed) textParts.push(trimmed);
      } else {
        nonText.push(block);
      }
    }
  }
  const merged: ContentBlock[] = [...nonText];
  if (textParts.length > 0) {
    merged.push({
      type: 'text',
      text: textParts.join('\n\n'),
      _meta: null,
      annotations: null,
    });
  }
  return merged;
}

/**
 * Immediately steer the active turn (or start one if idle) by draining all
 * queued messages and combining them with any additional `contentBlocks` from
 * the composer. Sends directly via `session/prompt` without cancelling ongoing
 * work so ACP servers that support mid-turn steering (such as `agy acp`) attach
 * the message at the next ReAct step after the current tool call completes.
 *
 * Returns `undefined` (no-op) when both the queue and `contentBlocks` are empty.
 */
export async function steerPrompt(
  client: AcpClient,
  sessionId: SessionId,
  contentBlocks: ContentBlock[] = [],
): Promise<PromptResult | undefined> {
  const store = sessionStore.getState();
  store.setQueuePaused(sessionId, false);
  const queued = store.drainQueuedMessages(sessionId);
  const groups: ContentBlock[][] = [
    ...queued.map((q) => q.content),
    ...(contentBlocks.length > 0 ? [contentBlocks] : []),
  ];
  const merged = mergePromptBlockGroups(groups);
  if (merged.length === 0) return undefined;
  const isStreaming = store.sessions.get(sessionId)?.isStreaming ?? false;
  return sendPrompt(client, sessionId, merged, {
    deferUserMessage: isStreaming && client.protocolVersion !== 2,
  });
}

function waitUntilSessionIdle(sessionId: SessionId, timeoutMs = 2000): Promise<void> {
  const current = sessionStore.getState().sessions.get(sessionId);
  if (!current || !current.isStreaming) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    const unsub = sessionStore.subscribe((state) => {
      const s = state.sessions.get(sessionId);
      if (!s || !s.isStreaming) finish();
    });
  });
}

/**
 * Interrupt the active agent turn so pending steer prompt(s) execute immediately
 * instead of waiting for the current tool/thought cycle to finish.
 *
 * Sends `session/cancel`, waits for the in-flight steer RPC(s) to report whether
 * the agent cancelled them along with the interrupted turn, and re-sends them
 * immediately ONLY if they were cancelled (never double-sending if the agent
 * already promoted the steer into execution).
 */
export async function interruptPendingSteers(
  client: AcpClient,
  sessionId: SessionId,
): Promise<PromptResult | undefined> {
  const data = sessionStore.getState().sessions.get(sessionId);
  const pending = data?.pendingSteers ?? [];
  if (pending.length === 0) return undefined;
  if (activeInterruptSessions.has(sessionId)) return undefined;

  const steerIds = pending.map((s) => s.id);
  const mergedBlocks = mergePromptBlockGroups(pending.map((s) => s.content));
  if (mergedBlocks.length === 0) return undefined;

  const flights = (pendingSteerFlights.get(sessionId) ?? []).filter((f) =>
    steerIds.includes(f.steerId),
  );
  const trackedSteerIds = new Set(flights.map((f) => f.steerId));

  activeInterruptSessions.add(sessionId);
  for (const id of steerIds) interruptingSteerIds.add(id);

  try {
    await cancelPrompt(client, sessionId, { pauseQueue: false });

    // Wait briefly for in-flight steer RPCs to settle so we know whether cancel
    // aborted them too or whether the agent already promoted/kept executing them.
    // Never resend on timeout or non-cancelled settlement — otherwise agents that
    // already accepted the steer into execution receive a duplicate USER_INPUT.
    let shouldResend = flights.length === 0;
    if (flights.length > 0) {
      const outcomes = await Promise.race([
        Promise.all(flights.map((f) => f.promise)),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (outcomes && outcomes.every((o) => o.cancelled)) {
        shouldResend = true;
      }
    }

    if (!shouldResend) {
      // If the flight settled without cancellation or timed out still running,
      // leave the agent executing cleanly without double-sending.
      if (trackedSteerIds.size > 0) {
        return undefined;
      }
    }

    await waitUntilSessionIdle(sessionId, 1500);

    // Ensure no stale pending steer entries remain before re-sending cleanly.
    const store = sessionStore.getState();
    for (const id of steerIds) {
      store.removePendingSteer(sessionId, id);
    }

    return await sendPrompt(client, sessionId, mergedBlocks);
  } finally {
    for (const id of steerIds) interruptingSteerIds.delete(id);
    activeInterruptSessions.delete(sessionId);
  }
}
