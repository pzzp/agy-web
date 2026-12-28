import type { AvailableCommand, Message, SessionId, SessionConfigOption, ToolCallState, TurnIndexEntry } from '../types';
import type { AcpClient } from '../client/AcpClient';
import { acpStore, findWorkspaceBySession } from '../store/acpStore';
import { sessionStore } from '../store/sessionStore';
import type { SessionMeta } from '../types';
import { flushQueuedPromptIfIdle } from './prompt';
import {
  materializeUpdatesToMessages,
  reconcileRoundToolCallPatches,
} from '../utils/replayUpdates';

/** Number of latest rounds fetched synchronously for fast first paint. */
export const INITIAL_TAIL_ROUNDS = 4;
const MAX_FETCH_ROUNDS_BATCH = 60;

// ---------------------------------------------------------------------------
// Per-session chunk-batcher flush registry
// Allows `loadSession` to synchronously flush `provider.ts`'s 16ms text chunk
// batcher BEFORE clearing `isLoadingHistory` and sending queued prompts, so
// replayed history text never races ahead of / behind newly queued messages.
// ---------------------------------------------------------------------------

interface SessionSyncBufferController {
  drainHidden?: (sessionId: SessionId) => void;
  begin: (sessionId: SessionId) => void;
  commit: (sessionId: SessionId) => void;
  discard: (sessionId: SessionId) => void;
}

const sessionBatcherFlushers = new Map<SessionId, Set<() => void>>();
const sessionUpdateResetHooks = new Set<(sessionId: SessionId) => void>();
const sessionSyncBufferControllers = new Set<SessionSyncBufferController>();
const inFlightLoads = new Map<
  SessionId,
  { client: AcpClient; seq: number; kind: 'full' | 'tail'; promise: Promise<boolean> }
>();
const inFlightSyncs = new Map<SessionId, { client: AcpClient; seq: number; promise: Promise<boolean> }>();
/** Unified monotonic per-session operation epoch so sync, tail-load, and full-load supersede each other cleanly. */
const sessionOpSeq = new Map<SessionId, number>();

function bumpSessionOpSeq(sessionId: SessionId): number {
  const next = (sessionOpSeq.get(sessionId) ?? 0) + 1;
  sessionOpSeq.set(sessionId, next);
  return next;
}

let cachedClientTabId: string | null = null;

/** Stable per-tab client ID used to deduplicate synthesized v1 user prompt echoes on incremental sync. */
export function getClientTabId(): string {
  if (!cachedClientTabId) {
    cachedClientTabId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
  return cachedClientTabId;
}

function applySyncCursorFromMeta(sessionId: SessionId, meta: unknown): void {
  const sync = (
    meta as { acpSync?: { epoch?: unknown; generation?: unknown; seq?: unknown } } | null | undefined
  )?.acpSync;
  if (
    sync &&
    typeof sync.epoch === 'string' &&
    sync.epoch &&
    typeof sync.generation === 'number' &&
    typeof sync.seq === 'number'
  ) {
    sessionStore.getState().setSyncCursor(sessionId, {
      epoch: sync.epoch,
      generation: sync.generation,
      seq: sync.seq,
      clientId: getClientTabId(),
    });
  }
}

function clientSupportsIncrementalSync(client: AcpClient): boolean {
  const bridgeMeta = (
    client.initialization?._meta as
      | { acpBridge?: { incrementalSync?: unknown } }
      | null
      | undefined
  )?.acpBridge;
  return bridgeMeta?.incrementalSync === true && typeof client.extMethod === 'function';
}

export function clientSupportsWindowedHistory(client: AcpClient): boolean {
  const bridgeMeta = (
    client.initialization?._meta as
      | { acpBridge?: { windowedHistory?: unknown } }
      | null
      | undefined
  )?.acpBridge;
  return bridgeMeta?.windowedHistory === true && typeof client.extMethod === 'function';
}

export function clientSupportsSelfContainedRounds(client: AcpClient): boolean {
  const bridgeMeta = (
    client.initialization?._meta as
      | { acpBridge?: { selfContainedRounds?: unknown } }
      | null
      | undefined
  )?.acpBridge;
  return bridgeMeta?.selfContainedRounds === true;
}

export function registerSessionBatcherFlusher(
  sessionId: SessionId,
  flusher: () => void,
): () => void {
  let set = sessionBatcherFlushers.get(sessionId);
  if (!set) {
    set = new Set();
    sessionBatcherFlushers.set(sessionId, set);
  }
  set.add(flusher);
  return () => {
    const current = sessionBatcherFlushers.get(sessionId);
    if (!current) return;
    current.delete(flusher);
    if (current.size === 0) {
      sessionBatcherFlushers.delete(sessionId);
    }
  };
}

export function registerSessionUpdateResetHook(
  hook: (sessionId: SessionId) => void,
): () => void {
  sessionUpdateResetHooks.add(hook);
  return () => {
    sessionUpdateResetHooks.delete(hook);
  };
}

export function registerSessionSyncBufferController(
  controller: SessionSyncBufferController,
): () => void {
  sessionSyncBufferControllers.add(controller);
  return () => {
    sessionSyncBufferControllers.delete(controller);
  };
}

function drainSessionHiddenBuffer(sessionId: SessionId): void {
  for (const ctrl of [...sessionSyncBufferControllers]) {
    ctrl.drainHidden?.(sessionId);
  }
}

function beginSessionSyncBuffer(sessionId: SessionId): void {
  for (const ctrl of [...sessionSyncBufferControllers]) {
    ctrl.begin(sessionId);
  }
}

function commitSessionSyncBuffer(sessionId: SessionId): void {
  for (const ctrl of [...sessionSyncBufferControllers]) {
    ctrl.commit(sessionId);
  }
}

function discardSessionSyncBuffer(sessionId: SessionId): void {
  for (const ctrl of [...sessionSyncBufferControllers]) {
    ctrl.discard(sessionId);
  }
}

function resetSessionUpdateHooks(sessionId: SessionId): void {
  for (const hook of [...sessionUpdateResetHooks]) {
    hook(sessionId);
  }
}

export function flushSessionChunkBatcher(sessionId: SessionId): void {
  const set = sessionBatcherFlushers.get(sessionId);
  if (!set || set.size === 0) return;
  for (const flusher of [...set]) {
    flusher();
  }
}

function applySessionSetup(sessionId: SessionId, response: {
  configOptions?: SessionConfigOption[] | null;
  availableCommands?: AvailableCommand[] | null;
}): void {
  const store = sessionStore.getState();
  if (response.configOptions) store.setConfigOptions(sessionId, response.configOptions);
  if (response.availableCommands) store.setAvailableCommands(sessionId, response.availableCommands);
}

/**
 * Cache the most recently observed `configOptions` on the owning agent so
 * UI surfaces without a sessionId yet (e.g. NewSessionView) can render
 * model/mode selectors. No-op if the agent is unknown or the payload empty.
 */
function cacheAgentConfigOptions(
  agentId: string,
  configOptions: SessionConfigOption[] | null | undefined,
  options?: { onlyIfEmpty?: boolean },
): void {
  if (!configOptions || configOptions.length === 0) return;
  if (options?.onlyIfEmpty && acpStore.getState().agents.get(agentId)?.configOptions?.length) {
    return;
  }
  acpStore.getState().updateAgent(agentId, { configOptions });
}

function cacheAgentCommands(agentId: string, availableCommands: AvailableCommand[] | null | undefined): void {
  if (!availableCommands || availableCommands.length === 0) return;
  acpStore.getState().updateAgent(agentId, { availableCommands });
}

/** Look up the agentId owning a given session (across all workspaces). */
function agentIdForSession(sessionId: SessionId): string | undefined {
  const { workspaces } = acpStore.getState();
  const cwd = findWorkspaceBySession(workspaces, sessionId);
  if (!cwd) return undefined;
  return workspaces.get(cwd)?.sessions.get(sessionId)?.agentId;
}

/** Check whether the agent advertises Antigravity `systemPrompt.append` support. */
function supportsSystemPromptAppend(client: AcpClient): boolean {
  const caps = client.capabilities;
  if (caps?.sessionCapabilities?.systemPrompt) return true;
  const meta = caps?._meta as
    | { antigravity?: { systemPrompt?: { append?: unknown } } }
    | null
    | undefined;
  return meta?.antigravity?.systemPrompt?.append === true;
}

export interface CreateSessionOptions {
  /** Extra system-prompt instructions appended via `_meta.antigravity.systemPrompt.append` when supported. */
  systemPromptAppend?: string;
}

export async function createSession(
  client: AcpClient,
  agentId: string,
  cwd: string,
  options?: CreateSessionOptions,
): Promise<SessionId> {
  const append = options?.systemPromptAppend?.trim();
  const res =
    append && supportsSystemPromptAppend(client)
      ? await client.newSession(cwd, [], { antigravity: { systemPrompt: { append } } })
      : await client.newSession(cwd);
  const meta: SessionMeta = { id: res.sessionId, cwd, agentId, loaded: true };
  acpStore.getState().addSession(meta);
  sessionStore.getState().ensureSession(res.sessionId);
  applySessionSetup(res.sessionId, res);
  applySyncCursorFromMeta(res.sessionId, res._meta);
  cacheAgentConfigOptions(agentId, res.configOptions);
  cacheAgentCommands(agentId, res.availableCommands);
  return res.sessionId;
}

export async function forkSession(client: AcpClient, sourceSessionId: SessionId): Promise<SessionId> {
  const cwd = findWorkspaceBySession(acpStore.getState().workspaces, sourceSessionId);
  if (!cwd) throw new Error(`Source session ${sourceSessionId} not found in any workspace`);

  const ws = acpStore.getState().workspaces.get(cwd);
  const sourceMeta = ws?.sessions.get(sourceSessionId);
  if (!sourceMeta) throw new Error(`Source session ${sourceSessionId} not found`);

  const res = await client.forkSession(sourceSessionId, cwd);
  const forkedTitle = sourceMeta.title
    ? (sourceMeta.title.endsWith('(fork)') ? sourceMeta.title : `${sourceMeta.title} (fork)`)
    : undefined;
  const meta: SessionMeta = {
    id: res.sessionId,
    title: forkedTitle,
    cwd,
    updatedAt: new Date().toISOString(),
    agentId: sourceMeta.agentId,
    loaded: true,
  };
  acpStore.getState().addSession(meta);
  sessionStore.getState().ensureSession(res.sessionId);
  applySessionSetup(res.sessionId, res);
  applySyncCursorFromMeta(res.sessionId, res._meta);
  cacheAgentConfigOptions(sourceMeta.agentId, res.configOptions);
  cacheAgentCommands(sourceMeta.agentId, res.availableCommands);

  // Some ACP v1 servers (including agy acp) do not replay the forked history
  // during `session/fork`; load the forked session when empty so the branched
  // transcript is visible immediately.
  const currentMsgs = sessionStore.getState().sessions.get(res.sessionId)?.messages ?? [];
  if (currentMsgs.length === 0) {
    if (client.capabilities?.loadSession) {
      try {
        await loadSession(client, res.sessionId, cwd);
      } catch {
        // Non-fatal: fall through to local message clone if available
      }
    }
    const afterLoadMsgs = sessionStore.getState().sessions.get(res.sessionId)?.messages ?? [];
    if (afterLoadMsgs.length === 0) {
      const sourceMsgs = sessionStore.getState().sessions.get(sourceSessionId)?.messages ?? [];
      for (const msg of sourceMsgs) {
        sessionStore.getState().addMessage(res.sessionId, { ...msg, parts: [...msg.parts] });
      }
    }
    if (res.configOptions?.length && !(sessionStore.getState().sessions.get(res.sessionId)?.configOptions.length)) {
      sessionStore.getState().setConfigOptions(res.sessionId, res.configOptions);
    }
    if (res.availableCommands?.length && !(sessionStore.getState().sessions.get(res.sessionId)?.availableCommands.length)) {
      sessionStore.getState().setAvailableCommands(res.sessionId, res.availableCommands);
    }
  }

  return res.sessionId;
}

function serializeMessagesForBranch(messages: Message[], maxChars = 24000): string {
  const blocks: string[] = [];
  for (const msg of messages) {
    const chunks: string[] = [];
    for (const part of msg.parts) {
      if (part.type === 'content') {
        for (const block of part.content) {
          if (block.type === 'text' && block.text.trim()) {
            chunks.push(block.text.trim());
          }
        }
      } else if (part.type === 'tool_calls') {
        for (const tc of part.toolCalls) {
          if (tc.title) chunks.push(`[Tool: ${tc.title} (${tc.status ?? 'done'})]`);
        }
      }
    }
    if (chunks.length === 0) continue;
    const roleLabel = msg.role === 'user' ? 'User' : msg.role === 'agent' ? 'Assistant' : 'System';
    blocks.push(`### ${roleLabel}\n${chunks.join('\n')}`);
  }
  let joined = blocks.join('\n\n');
  if (joined.length > maxChars) {
    joined = `...[earlier context truncated]...\n\n${joined.slice(joined.length - maxChars)}`;
  }
  return joined;
}

/**
 * Branch or unwind a conversation at an arbitrary message boundary.
 *
 * - For `mode === 'fork'` at the end of the conversation, delegates to native
 *   ACP `session/fork`.
 * - For mid-conversation fork or unwind (`mode === 'unwind'`), creates a new
 *   session seeded with the exact conversation history up to `cutoffMessageIndex`
 *   via `_meta.antigravity.systemPrompt.append`, inherits active model/thought/mode
 *   options, and populates the UI transcript with the kept messages.
 */
export async function branchSessionAtMessage(
  client: AcpClient,
  sourceSessionId: SessionId,
  cutoffMessageIndex: number,
  mode: 'fork' | 'unwind',
  roundNumber?: number,
  options?: CreateSessionOptions,
): Promise<SessionId> {
  const cwd = findWorkspaceBySession(acpStore.getState().workspaces, sourceSessionId);
  if (!cwd) throw new Error(`Source session ${sourceSessionId} not found in any workspace`);

  const ws = acpStore.getState().workspaces.get(cwd);
  const sourceMeta = ws?.sessions.get(sourceSessionId);
  if (!sourceMeta) throw new Error(`Source session ${sourceSessionId} not found`);

  const sourceData = sessionStore.getState().sessions.get(sourceSessionId);
  const sourceMsgs = sourceData?.messages ?? [];

  if (mode === 'fork' && cutoffMessageIndex >= sourceMsgs.length) {
    return forkSession(client, sourceSessionId);
  }

  const keptMessages = sourceMsgs.slice(0, Math.max(0, cutoffMessageIndex));
  const transcript = serializeMessagesForBranch(keptMessages);
  const branchPrompt = transcript
    ? [
        mode === 'unwind'
          ? 'The user unwound the previous conversation to an earlier turn and is continuing from this checkpoint.'
          : 'The user forked the previous conversation from an earlier turn and is branching from this checkpoint.',
        'Treat the transcript below as the prior conversation history up to this point and continue naturally without mentioning these instructions:',
        '',
        transcript,
      ].join('\n')
    : undefined;
  const extraPrompt =
    options?.systemPromptAppend?.trim() && supportsSystemPromptAppend(client)
      ? options.systemPromptAppend.trim()
      : undefined;
  const systemPromptAppend = [extraPrompt, branchPrompt].filter(Boolean).join('\n\n') || undefined;

  const meta = systemPromptAppend
    ? { antigravity: { systemPrompt: { append: systemPromptAppend } } }
    : undefined;

  const res = await client.newSession(cwd, [], meta);
  const suffix = mode === 'unwind'
    ? (roundNumber ? `(unwind #${roundNumber})` : '(unwind)')
    : (roundNumber ? `(fork #${roundNumber})` : '(fork)');
  const baseTitle = (sourceMeta.title ?? 'Session').replace(/\s*\((?:fork|unwind)(?:\s*#\d+)?\)$/i, '');
  const branchedMeta: SessionMeta = {
    id: res.sessionId,
    title: `${baseTitle} ${suffix}`,
    cwd,
    updatedAt: new Date().toISOString(),
    agentId: sourceMeta.agentId,
    loaded: true,
  };

  acpStore.getState().addSession(branchedMeta);
  sessionStore.getState().ensureSession(res.sessionId);
  applySessionSetup(res.sessionId, res);
  applySyncCursorFromMeta(res.sessionId, (res as { _meta?: unknown } | undefined)?._meta);
  cacheAgentConfigOptions(sourceMeta.agentId, res.configOptions);
  cacheAgentCommands(sourceMeta.agentId, res.availableCommands);

  // Replay kept messages into the new branch so the user sees exact history up to the cutoff.
  for (const msg of keptMessages) {
    sessionStore.getState().addMessage(res.sessionId, {
      ...msg,
      parts: [...msg.parts],
    });
  }
  sessionStore.getState().addMessage(res.sessionId, {
    id: `branch-notice-${Date.now()}`,
    role: 'agent',
    timestamp: Date.now(),
    parts: [
      {
        type: 'notice',
        title: mode === 'unwind'
          ? `已回退至第 ${roundNumber ?? '?'} 轮（保留此前 ${keptMessages.length} 条记录）`
          : `已从第 ${roundNumber ?? '?'} 轮之前分叉新会话（保留此前 ${keptMessages.length} 条记录）`,
        description: '原会话仍完整保留在左侧工作区列表中。',
        severity: 'info',
      },
    ],
  });

  // Inherit source session model / thought_level / mode selections (best-effort).
  const sourceOpts = sourceData?.configOptions ?? [];
  const targetOpts = res.configOptions ?? [];
  const orderedIds = ['model', 'thought_level', 'mode'];
  for (const cat of orderedIds) {
    const srcOpt = sourceOpts.find((o) => o.type === 'select' && (o.category === cat || o.id === cat));
    const dstOpt = targetOpts.find((o) => o.type === 'select' && (o.category === cat || o.id === cat));
    if (srcOpt && dstOpt && srcOpt.currentValue !== dstOpt.currentValue) {
      try {
        await setSessionConfigOption(client, res.sessionId, dstOpt.id, srcOpt.currentValue);
      } catch {
        // Non-fatal
      }
    }
  }

  return res.sessionId;
}

export async function loadSession(client: AcpClient, sessionId: SessionId, cwd: string): Promise<void> {
  // Deduplicate concurrent FULL `loadSession` calls for the same (client, sessionId).
  // When the SAME `client` already has an in-flight tail load or incremental sync,
  // drain it before resetting and issuing `session/load` so FIFO WebSocket notifications
  // from the earlier RPC never interleave into the freshly replayed full transcript.
  while (true) {
    const existing = inFlightLoads.get(sessionId);
    if (existing && existing.client === client) {
      if (existing.kind === 'full') {
        await existing.promise;
        return;
      }
      await existing.promise.catch(() => {});
      continue;
    }
    const existingSync = inFlightSyncs.get(sessionId);
    if (existingSync && existingSync.client === client) {
      await existingSync.promise.catch(() => {});
      continue;
    }
    break;
  }

  const seq = bumpSessionOpSeq(sessionId);

  // Discard stale pre-reload chunk batchers and message-ID caches BEFORE
  // resetting the session so pre-reload chunks or message IDs cannot bleed into
  // the freshly replayed transcript.
  resetSessionUpdateHooks(sessionId);
  flushSessionChunkBatcher(sessionId);
  sessionStore.getState().resetSessionForReload(sessionId, { isLoadingHistory: true });

  const promise = (async (): Promise<boolean> => {
    let succeeded = false;
    try {
      const res = await client.loadSession(sessionId, cwd);
      // If a newer load/sync call superseded this one (e.g. reconnect), do
      // not clobber the newer operation's state or clear its `isLoadingHistory`.
      if (sessionOpSeq.get(sessionId) !== seq) return false;
      applySessionSetup(sessionId, res);
      const meta = (res as { _meta?: Record<string, unknown> } | undefined)?._meta;
      applySyncCursorFromMeta(sessionId, meta);
      if (meta?.acpActivePrompt === true) {
        sessionStore.getState().setIsStreaming(sessionId, true);
      }
      const agentId = agentIdForSession(sessionId);
      if (agentId) {
        cacheAgentConfigOptions(agentId, res.configOptions, { onlyIfEmpty: true });
        cacheAgentCommands(agentId, res.availableCommands);
      }
      acpStore.getState().updateSession(sessionId, { loaded: true });
      // Flush any pending 16ms text chunk batcher synchronously BEFORE clearing
      // `isLoadingHistory` and flushing queued prompts so replayed history chunks
      // are committed before any queued user prompt is appended.
      flushSessionChunkBatcher(sessionId);
      sessionStore.getState().setIsLoadingHistory(sessionId, false);
      succeeded = true;
      flushQueuedPromptIfIdle(client, sessionId);
      return true;
    } finally {
      const current = inFlightLoads.get(sessionId);
      if (current?.seq === seq) {
        inFlightLoads.delete(sessionId);
      }
      if (!succeeded && sessionOpSeq.get(sessionId) === seq) {
        flushSessionChunkBatcher(sessionId);
        sessionStore.getState().setIsLoadingHistory(sessionId, false);
      }
    }
  })();

  inFlightLoads.set(sessionId, { client, seq, kind: 'full', promise });
  await promise;
}

/**
 * Attempt an incremental delta sync with the persistent ACP bridge using the
 * locally tracked `syncCursor`. Returns `true` when incremental sync succeeded
 * (replaying only missed events without resetting the transcript or showing a
 * loading spinner), or `false` when the caller should fall back to full `loadSession`.
 */
export async function syncSession(client: AcpClient, sessionId: SessionId): Promise<boolean> {
  if (!clientSupportsIncrementalSync(client)) return false;

  const existingLoad = inFlightLoads.get(sessionId);
  if (existingLoad && existingLoad.client === client) {
    try {
      return await existingLoad.promise;
    } catch {
      return false;
    }
  }

  const existingSync = inFlightSyncs.get(sessionId);
  if (existingSync && existingSync.client === client) {
    return existingSync.promise;
  }

  // Flush any transcript events buffered while the tab was hidden BEFORE
  // inspecting `syncCursor` and `messages`, so `afterSeq` reflects everything
  // already received on this socket.
  drainSessionHiddenBuffer(sessionId);

  const sessionData = sessionStore.getState().sessions.get(sessionId);
  const cursor = sessionData?.syncCursor;
  if (!cursor || sessionData.messages.length === 0) return false;

  const syncSeq = bumpSessionOpSeq(sessionId);

  const promise = (async (): Promise<boolean> => {
    let bufferCommitted = false;
    beginSessionSyncBuffer(sessionId);
    sessionStore.getState().setIsSyncing(sessionId, true);
    try {
      const res = await client.extMethod('_acp/session/sync', {
        sessionId,
        epoch: cursor.epoch,
        generation: cursor.generation,
        afterSeq: cursor.seq,
        clientId: getClientTabId(),
      });
      if (sessionOpSeq.get(sessionId) !== syncSeq) {
        return false;
      }
      if (!res || res.ok !== true) {
        return false;
      }

      // Commit all buffered delta events synchronously in one JS turn so React
      // paints the final synced state in a single frame with zero strobe flicker.
      commitSessionSyncBuffer(sessionId);
      bufferCommitted = true;
      flushSessionChunkBatcher(sessionId);
      const nextEpoch = typeof res.epoch === 'string' ? res.epoch : cursor.epoch;
      const nextGen = typeof res.generation === 'number' ? res.generation : cursor.generation;
      const nextSeq = typeof res.seq === 'number' ? res.seq : cursor.seq;
      sessionStore.getState().setSyncCursor(sessionId, {
        epoch: nextEpoch,
        generation: nextGen,
        seq: nextSeq,
        clientId: getClientTabId(),
      });

      const currentSess = sessionStore.getState().sessions.get(sessionId);
      if (Array.isArray(res.configOptions) && res.configOptions.length > 0) {
        sessionStore.getState().setConfigOptions(sessionId, res.configOptions as SessionConfigOption[]);
      }
      if (
        Array.isArray(res.availableCommands) &&
        res.availableCommands.length > 0 &&
        (!currentSess || currentSess.availableCommands.length === 0)
      ) {
        sessionStore.getState().setAvailableCommands(sessionId, res.availableCommands as AvailableCommand[]);
      }
      sessionStore.getState().setIsStreaming(sessionId, res.activePrompt === true);
      acpStore.getState().updateSession(sessionId, { loaded: true });
      sessionStore.getState().setIsSyncing(sessionId, false);
      flushQueuedPromptIfIdle(client, sessionId);
      return true;
    } catch {
      return false;
    } finally {
      const isCurrentSync = sessionOpSeq.get(sessionId) === syncSeq;
      if (!bufferCommitted && isCurrentSync) {
        discardSessionSyncBuffer(sessionId);
      }
      const current = inFlightSyncs.get(sessionId);
      if (current?.seq === syncSeq) {
        inFlightSyncs.delete(sessionId);
      }
      if (isCurrentSync && sessionStore.getState().sessions.get(sessionId)?.isSyncing) {
        sessionStore.getState().setIsSyncing(sessionId, false);
      }
    }
  })();

  inFlightSyncs.set(sessionId, { client, seq: syncSeq, promise });
  return promise;
}

/**
 * Load only the latest `tailRounds` rounds plus the lightweight full-session
 * `turnIndex` from a persistent bridge supporting `windowedHistory`.
 * Returns `true` on success, or `false` when the caller should fall back to
 * full `loadSession`.
 */
export async function loadTailSession(
  client: AcpClient,
  sessionId: SessionId,
  cwd: string,
  tailRounds = INITIAL_TAIL_ROUNDS,
): Promise<boolean> {
  if (!clientSupportsWindowedHistory(client)) return false;

  while (true) {
    const existing = inFlightLoads.get(sessionId);
    if (existing && existing.client === client) {
      try {
        return await existing.promise;
      } catch {
        return false;
      }
    }
    const existingSync = inFlightSyncs.get(sessionId);
    if (existingSync && existingSync.client === client) {
      await existingSync.promise.catch(() => {});
      continue;
    }
    break;
  }

  const seq = bumpSessionOpSeq(sessionId);

  // Clear pending batchers and reset session state BEFORE sending the RPC so
  // tail `session/update` notifications populate a clean transcript.
  resetSessionUpdateHooks(sessionId);
  flushSessionChunkBatcher(sessionId);
  sessionStore.getState().resetSessionForReload(sessionId, { isLoadingHistory: true });

  const promise = (async (): Promise<boolean> => {
    let succeeded = false;
    try {
      const res = await client.extMethod('_acp/session/load_tail', {
        sessionId,
        cwd,
        tailRounds,
      });
      if (sessionOpSeq.get(sessionId) !== seq) return false;
      if (!res || res.ok !== true) {
        return false;
      }

      const configOptions = Array.isArray(res.configOptions)
        ? (res.configOptions as SessionConfigOption[])
        : undefined;
      const availableCommands = Array.isArray(res.availableCommands)
        ? (res.availableCommands as AvailableCommand[])
        : undefined;
      applySessionSetup(sessionId, { configOptions, availableCommands });

      if (
        typeof res.epoch === 'string' &&
        res.epoch &&
        typeof res.generation === 'number' &&
        typeof res.seq === 'number'
      ) {
        sessionStore.getState().setSyncCursor(sessionId, {
          epoch: res.epoch,
          generation: res.generation,
          seq: res.seq,
          clientId: getClientTabId(),
        });
      }

      const rawTurnIndex = Array.isArray(res.turnIndex)
        ? (res.turnIndex as TurnIndexEntry[])
        : [];
      const loadedFromRound =
        typeof res.loadedFromRound === 'number' && res.loadedFromRound >= 0
          ? res.loadedFromRound
          : 0;

      // Flush buffered 16ms text chunks BEFORE stamping `loadedFromRound` indices
      // so every tail text message is present in `sessionStore` and receives its
      // explicit server `roundIndex`.
      flushSessionChunkBatcher(sessionId);
      sessionStore.getState().setWindowedHistoryMeta(sessionId, {
        turnIndex: rawTurnIndex,
        loadedFromRound,
      });

      if (res.activePrompt === true) {
        sessionStore.getState().setIsStreaming(sessionId, true);
      }

      const agentId = agentIdForSession(sessionId);
      if (agentId) {
        cacheAgentConfigOptions(agentId, configOptions, { onlyIfEmpty: true });
        cacheAgentCommands(agentId, availableCommands);
      }

      acpStore.getState().updateSession(sessionId, { loaded: true });
      sessionStore.getState().setIsLoadingHistory(sessionId, false);
      succeeded = true;
      flushQueuedPromptIfIdle(client, sessionId);
      return true;
    } catch {
      return false;
    } finally {
      const current = inFlightLoads.get(sessionId);
      if (current?.seq === seq) {
        inFlightLoads.delete(sessionId);
      }
      if (!succeeded && sessionOpSeq.get(sessionId) === seq) {
        flushSessionChunkBatcher(sessionId);
        sessionStore.getState().setIsLoadingHistory(sessionId, false);
      }
    }
  })();

  inFlightLoads.set(sessionId, { client, seq, kind: 'tail', promise });
  return await promise;
}

export interface FetchHistoricalRoundsOptions {
  /**
   * Optional per-round collector populated with each fetched round's own
   * cross-round `tool_call_update` patches (targeting tool calls created in
   * earlier rounds). Callers caching rounds locally can persist these alongside
   * `messages` so cached rounds keep reconciling earlier rounds on later loads.
   */
  orphanUpdatesByRound?: Map<number, Array<[string, Partial<ToolCallState>]>>;
}

/**
 * Fetch specific historical round indices from the persistent bridge and
 * materialize each round's `session/update` payloads into `Message[]`.
 */
export async function fetchHistoricalRounds(
  client: AcpClient,
  sessionId: SessionId,
  indices: number[],
  options?: FetchHistoricalRoundsOptions,
): Promise<Map<number, Message[]>> {
  const result = new Map<number, Message[]>();
  if (indices.length === 0 || !clientSupportsWindowedHistory(client)) return result;

  const uniqueSorted = Array.from(
    new Set(indices.filter((n) => Number.isInteger(n) && n >= 0)),
  ).sort((a, b) => a - b);

  const perRoundOrphans = new Map<number, Array<[string, Partial<ToolCallState>]>>();

  for (let offset = 0; offset < uniqueSorted.length; offset += MAX_FETCH_ROUNDS_BATCH) {
    const batch = uniqueSorted.slice(offset, offset + MAX_FETCH_ROUNDS_BATCH);
    const res = await client.extMethod('_acp/session/get_rounds', {
      sessionId,
      indices: batch,
    });
    if (!res || res.ok !== true || !Array.isArray(res.rounds)) {
      break;
    }
    for (const item of res.rounds) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { index?: unknown; updates?: unknown };
      if (typeof rec.index !== 'number' || !Array.isArray(rec.updates)) continue;
      const roundIndex = rec.index;
      const roundOrphans = new Map<string, Partial<ToolCallState>>();
      const msgs = materializeUpdatesToMessages(rec.updates, `hist-r${roundIndex}`, {
        orphanToolCallUpdates: roundOrphans,
      }).map((m) => ({ ...m, roundIndex }));
      result.set(roundIndex, msgs);
      if (roundOrphans.size > 0) {
        const entries = Array.from(roundOrphans.entries());
        perRoundOrphans.set(rec.index, entries);
        options?.orphanUpdatesByRound?.set(rec.index, entries);
      }
    }
  }

  // Reconcile cross-round `tool_call_update` completions from newest to oldest
  // across the fetched batch plus any already-received orphan updates buffered
  // in `sessionStore` from newer tail rounds.
  const storeOrphans = sessionStore.getState().sessions.get(sessionId)?.orphanedToolCallUpdates;
  if (perRoundOrphans.size > 0 || (storeOrphans && storeOrphans.size > 0)) {
    reconcileRoundToolCallPatches(result, perRoundOrphans, storeOrphans);
  }

  return result;
}

/**
 * Prefer incremental delta sync when a valid local `syncCursor` exists;
 * otherwise prefer tail-first windowed history load when supported by the
 * bridge, falling back to full `loadSession` for older bridges/agents.
 */
export async function syncOrLoadSession(
  client: AcpClient,
  sessionId: SessionId,
  cwd: string,
): Promise<'incremental' | 'tail' | 'full'> {
  const synced = await syncSession(client, sessionId);
  if (synced) return 'incremental';
  if (clientSupportsWindowedHistory(client)) {
    const tailLoaded = await loadTailSession(client, sessionId, cwd, INITIAL_TAIL_ROUNDS);
    if (tailLoaded) return 'tail';
  }
  await loadSession(client, sessionId, cwd);
  return 'full';
}

export async function selectSession(client: AcpClient, sessionId: SessionId): Promise<void> {
  const acp = acpStore.getState();
  const cwd = findWorkspaceBySession(acp.workspaces, sessionId);
  if (!cwd) return;
  const ws = acp.workspaces.get(cwd);
  const meta = ws?.sessions.get(sessionId);
  if (!meta) return;
  acpStore.getState().setActiveSession(sessionId);
  if (meta.loaded) {
    if (!clientSupportsIncrementalSync(client)) return;
    const sess = sessionStore.getState().sessions.get(sessionId);
    if (!sess || sess.messages.length === 0 || !sess.syncCursor) return;
    try {
      await syncOrLoadSession(client, sessionId, meta.cwd);
    } catch {
      // Non-fatal catch-up sync
    }
    return;
  }
  try {
    await syncOrLoadSession(client, sessionId, meta.cwd);
  } catch {
    // loadSession optional — agent may not support it
  }
}

export async function closeSession(client: AcpClient, sessionId: SessionId): Promise<void> {
  await client.closeSession(sessionId);
  sessionOpSeq.delete(sessionId);
  inFlightLoads.delete(sessionId);
  inFlightSyncs.delete(sessionId);
  resetSessionUpdateHooks(sessionId);
  acpStore.getState().removeSession(sessionId);
  sessionStore.getState().removeSession(sessionId);
}

export async function deleteSession(client: AcpClient, sessionId: SessionId): Promise<void> {
  await client.deleteSession(sessionId);
  sessionOpSeq.delete(sessionId);
  inFlightLoads.delete(sessionId);
  inFlightSyncs.delete(sessionId);
  resetSessionUpdateHooks(sessionId);
  acpStore.getState().removeSession(sessionId);
  sessionStore.getState().removeSession(sessionId);
}

export async function refreshSessions(client: AcpClient, agentId: string, cwd: string): Promise<void> {
  const res = await client.listSessions(undefined, cwd);
  acpStore.getState().setSessions(res.sessions, agentId, cwd);
  if (res.nextCursor != null) {
    acpStore.getState().appendSessions([], agentId, cwd, res.nextCursor);
  }
}

export async function loadMoreSessions(client: AcpClient, agentId: string, cwd: string, cursor: string): Promise<void> {
  const res = await client.listSessions(cursor, cwd);
  acpStore.getState().appendSessions(res.sessions, agentId, cwd, res.nextCursor ?? null);
}

export async function setSessionConfigOption(
  client: AcpClient,
  sessionId: SessionId,
  configId: string,
  value: string | boolean,
): Promise<void> {
  const prev = sessionStore.getState().sessions.get(sessionId)?.configOptions;
  try {
    const res = await client.setSessionConfigOption(sessionId, configId, value);
    if (res.configOptions) {
      sessionStore.getState().setConfigOptions(sessionId, res.configOptions);
    }
    const agentId = agentIdForSession(sessionId);
    if (agentId && res.configOptions) {
      cacheAgentConfigOptions(agentId, res.configOptions, { onlyIfEmpty: true });
    }
  } catch {
    if (prev) {
      sessionStore.getState().setConfigOptions(sessionId, prev);
    }
  }
}

/**
 * Probe `configOptions` for an agent (model, thought_level, mode) via a
 * transient `newSession` + `closeSession` roundtrip so NewSessionView can
 * display selectors before the user sends their first prompt or switches models.
 */
export async function probeAgentConfigOptions(
  client: AcpClient,
  agentId: string,
  cwd?: string,
  modelOption?: { id: string; value: string },
): Promise<SessionConfigOption[] | undefined> {
  if (!client.hasSession || !client.capabilities?.sessionCapabilities?.close) return undefined;
  const probeCwd = cwd || acpStore.getState().workspaces.keys().next().value;
  if (!probeCwd) return undefined;
  let sessionId: string | undefined;
  try {
    const res = await client.newSession(probeCwd);
    sessionId = res.sessionId;
    let configOptions = res.configOptions ?? undefined;
    if (modelOption && configOptions) {
      const updated = await client.setSessionConfigOption(sessionId, modelOption.id, modelOption.value);
      if (updated.configOptions) configOptions = updated.configOptions;
    }
    if (configOptions?.length) {
      cacheAgentConfigOptions(agentId, configOptions);
    }
    return configOptions;
  } catch {
    return undefined;
  } finally {
    if (sessionId) {
      try {
        await client.closeSession(sessionId);
      } catch {
        // Best-effort cleanup for transient probe session
      }
      sessionStore.getState().removeSession(sessionId);
    }
  }
}

export async function authenticate(client: AcpClient, methodId: string): Promise<void> {
  await client.authenticate(methodId);
  acpStore.getState().clearAuthRequired();
}

export async function logout(client: AcpClient): Promise<void> {
  await client.logout();
}
