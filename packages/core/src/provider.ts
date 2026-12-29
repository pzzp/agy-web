import { AcpClient } from './client/AcpClient';
import { acpStore } from './store/acpStore';
import { sessionStore } from './store/sessionStore';
import { skillStore } from './store/skillStore';
import type { AcpHost, AgentConfig, ContentBlock, ForegroundActivity, PermissionRequest, PermissionResponse, SessionEvent, SessionId } from './types';
import { mergeMetadata } from './protocol/metadata';
import {
  extractStepsPlan,
  messageHasTextBlock,
  plansEqual,
  toolCallPatch,
} from './utils/replayUpdates';
import {
  getClientTabId,
  probeAgentConfigOptions,
  registerSessionBatcherFlusher,
  registerSessionSyncBufferController,
  registerSessionUpdateResetHook,
} from './actions/sessions';
import { rebindAllQueuedPromptClients } from './actions/prompt';

function generateMsgId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

// ---------------------------------------------------------------------------
// Content chunk batching — reduces React re-render frequency during streaming
// by accumulating text chunks over a short window and applying them as a
// single merged update instead of firing on every individual chunk.
//
// Batching is scoped PER SESSION: each session owns its own buffer + flush
// timer, so a busy session running tool calls cannot interrupt another
// session's accumulation window. See `setupSessionUpdateHandler`.
// ---------------------------------------------------------------------------

const BATCH_WINDOW_MS = 16; // ~1 frame at 60 fps — imperceptible delay, aligned with display

/** Check whether a ContentBlock is a plain text block (suitable for batching). */
function isTextBlock(block: ContentBlock): block is ContentBlock & { type: 'text'; text: string } {
  return block.type === 'text' && !('annotations' in block && block.annotations != null);
}

export interface HostActivityEntry {
  runningTasks: number;
  runningSubagents: number;
  activePrompt: boolean;
  pendingPermission?: boolean;
}

export type HostActivityMap = Record<string, HostActivityEntry>;

const hostActivityListeners = new Set<(active: HostActivityMap, agentId?: string) => void>();

export function subscribeHostActivity(
  listener: (active: HostActivityMap, agentId?: string) => void,
): () => void {
  hostActivityListeners.add(listener);
  return () => {
    hostActivityListeners.delete(listener);
  };
}

export function emitHostActivityUpdate(active: HostActivityMap, agentId?: string): void {
  for (const listener of hostActivityListeners) {
    listener(active, agentId);
  }
}

export interface MultiAgentProviderOptions {
  /**
   * Initial built-in agent set supplied by the host (e.g. its default agent
   * config). Optional — a host with no built-in agents can omit it and rely on
   * user-added agents (persisted to `storage('agents')`) instead. Defaults to
   * `[]`.
   */
  agents?: AgentConfig[];
}

export interface ReconnectAgentOptions {
  /** Session IDs to preserve across the page-1 refresh (e.g. visible split panes). */
  preserveSessionIds?: ReadonlySet<SessionId>;
}

export interface MultiAgentProviderInstance {
  ready: boolean;
  subscribe(fn: () => void): () => void;
  destroy(): void;
  getClient(agentId: string): AcpClient | null;
  addAgent(config: AgentConfig): Promise<void>;
  removeAgent(agentId: string): Promise<void>;
  reconnectAgent(agentId: string, options?: ReconnectAgentOptions): Promise<void>;
}

function setupSessionUpdateHandler(client: AcpClient, agentId?: string): () => void {
  // 追踪每个 session+role 的当前 messageId
  // 只有连续的同类型 chunk 才复用，中间插入其他类型消息时清除缓存
  const lastMsgIdBySession = new Map<string, Record<string, string>>();

  // --- Per-session chunk batching ---
  // 每个 session 独享自己的 buffer + flush timer，互不打断：
  // 某个 session 频繁触发 tool_call 不会再把其他 session 正在累积的文本提前冲掉。
  interface ChunkBatch {
    messageId: string;
    protocolMessageId?: string;
    role: 'agent' | 'user';
    /** Whether this batch targets `appendContent` or `appendThought`. */
    batchType: 'content' | 'thought';
    /** Accumulated text for text-type blocks only. Non-text blocks are NOT batched. */
    mergedText: string;
  }
  interface SessionBatcher {
    /** Keyed by "messageId:role:batchType" */
    buffer: Map<string, ChunkBatch>;
    timer: ReturnType<typeof setTimeout> | null;
    unregister: () => void;
  }
  /** 仅持有「有待 flush 文本」的 session，flush 后即移除，避免长期驻留泄漏。 */
  const batchers = new Map<string, SessionBatcher>();
  const syncBuffers = new Map<string, SessionEvent[]>();
  const hiddenTabBuffers = new Map<string, SessionEvent[]>();
  const MAX_HIDDEN_TAB_BUFFERED_EVENTS = 5000;
  const activeForeground = new Map<string, number>();
  const lastAgentStreamAtBySession = new Map<string, number>();

  function makeBatchKey(messageId: string, role: string, batchType: 'content' | 'thought'): string {
    return `${messageId}:${role}:${batchType}`;
  }

  /** Flush 并清理指定 session 的批次（timer + buffer）。无批次时为 no-op。 */
  function flushSessionBatcher(sessionId: string): void {
    const batcher = batchers.get(sessionId);
    if (!batcher) return;
    if (batcher.timer) {
      clearTimeout(batcher.timer);
      batcher.timer = null;
    }
    batchers.delete(sessionId);
    batcher.unregister();
    if (batcher.buffer.size === 0) {
      return;
    }

    const store = sessionStore.getState();
    for (const [, batch] of batcher.buffer) {
      const block: ContentBlock = {
        type: 'text',
        text: batch.mergedText,
        _meta: null,
        annotations: null,
      };
      if (batch.batchType === 'content') {
        store.appendContent(sessionId, batch.messageId, batch.role, block);
      } else {
        store.appendThought(sessionId, batch.messageId, batch.role, block);
      }
      if (batch.protocolMessageId) {
        const msg = sessionStore
          .getState()
          .sessions.get(sessionId)
          ?.messages.find((m) => m.id === batch.messageId);
        if (msg && msg.protocolMessageId !== batch.protocolMessageId) {
          store.updateMessage(sessionId, batch.messageId, {
            protocolMessageId: batch.protocolMessageId,
          });
        }
      }
    }
    batcher.buffer.clear();
  }

  function scheduleFlush(sessionId: string, batcher: SessionBatcher): void {
    if (batcher.timer) return;
    batcher.timer = setTimeout(() => flushSessionBatcher(sessionId), BATCH_WINDOW_MS);
  }

  /**
   * Enqueue a text content/thought chunk for batched processing.
   * Non-text blocks must be applied directly after calling flushSessionBatcher(sessionId) first
   * to preserve message ordering.
   */
  function enqueueTextChunk(
    sessionId: string,
    messageId: string,
    role: 'agent' | 'user',
    batchType: 'content' | 'thought',
    text: string,
    protocolMessageId?: string,
  ): void {
    let batcher = batchers.get(sessionId);
    if (!batcher) {
      const unregister = registerSessionBatcherFlusher(sessionId, () => flushSessionBatcher(sessionId));
      batcher = { buffer: new Map(), timer: null, unregister };
      batchers.set(sessionId, batcher);
    }
    const key = makeBatchKey(messageId, role, batchType);
    const existing = batcher.buffer.get(key);
    if (existing) {
      existing.mergedText += text;
      if (protocolMessageId) existing.protocolMessageId = protocolMessageId;
    } else {
      batcher.buffer.set(key, {
        messageId,
        ...(protocolMessageId ? { protocolMessageId } : {}),
        role,
        batchType,
        mergedText: text,
      });
    }
    scheduleFlush(sessionId, batcher);
  }

  /** Discard pending buffered text for a session without committing it (used before reload reset). */
  function discardSessionBatcher(sessionId: string): void {
    const batcher = batchers.get(sessionId);
    if (!batcher) return;
    if (batcher.timer) {
      clearTimeout(batcher.timer);
      batcher.timer = null;
    }
    batchers.delete(sessionId);
    batcher.unregister();
    batcher.buffer.clear();
  }

  /** Teardown：冲掉所有 session 的待处理文本（防丢失）并清空 timer（防泄漏/串扰）。 */
  function destroyAllBatchers(): void {
    for (const sessionId of [...batchers.keys()]) {
      flushSessionBatcher(sessionId);
    }
    batchers.clear();
  }

  const unsubResetHook = registerSessionUpdateResetHook((sid) => {
    discardSessionBatcher(sid);
    syncBuffers.delete(sid);
    hiddenTabBuffers.delete(sid);
    lastMsgIdBySession.delete(sid);
    activeForeground.delete(sid);
    lastAgentStreamAtBySession.delete(sid);
  });

  function resolveMsgId(sessionId: string, role: string, messageId?: string): string {
    // 如果 chunk 自带 messageId，直接使用并更新缓存
    if (messageId) {
      if (!lastMsgIdBySession.has(sessionId)) lastMsgIdBySession.set(sessionId, {});
      lastMsgIdBySession.get(sessionId)![role] = messageId;
      return messageId;
    }

    // 尝试从缓存复用
    const sessionCache = lastMsgIdBySession.get(sessionId);
    const tracked = sessionCache?.[role];
    if (tracked) return tracked;

    // On a fresh handler (e.g. right after in-place reconnect or IndexedDB
    // hydration mid-stream), seamlessly continue the trailing agent/thought
    // message bubble instead of splitting the interrupted paragraph into two.
    if (!sessionCache && (role === 'agent' || role === 'thought')) {
      const msgs = sessionStore.getState().sessions.get(sessionId)?.messages;
      const lastMsg = msgs && msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
      const lastPart = lastMsg?.parts[lastMsg.parts.length - 1];
      const expectedPartType = role === 'thought' ? 'thought' : 'content';
      if (
        lastMsg &&
        lastMsg.role === 'agent' &&
        !lastMsg.stopReason &&
        lastPart?.type === expectedPartType
      ) {
        lastMsgIdBySession.set(sessionId, { [role]: lastMsg.id });
        return lastMsg.id;
      }
    }

    // 缓存中没有，生成新 ID 并缓存
    const newId = generateMsgId();
    if (!lastMsgIdBySession.has(sessionId)) lastMsgIdBySession.set(sessionId, {});
    lastMsgIdBySession.get(sessionId)![role] = newId;
    return newId;
  }

  function clearMsgIdCache(sessionId: string, ...roles: string[]) {
    const cache = lastMsgIdBySession.get(sessionId);
    if (!cache) return;
    for (const role of roles) delete cache[role];
  }

  function trackForeground(sessionId: string, activity: ForegroundActivity | null): void {
    flushSessionBatcher(sessionId);
    const store = sessionStore.getState();
    const { state, stopReason } = activity ?? { state: 'unconfirmed' };
    if ((state === 'running' || state === 'requires_action') && !activeForeground.has(sessionId)) {
      activeForeground.set(sessionId, store.sessions.get(sessionId)?.messages.length ?? 0);
    }
    if (state === 'idle' || activity === null) {
      const start = activeForeground.get(sessionId);
      activeForeground.delete(sessionId);
      if (state === 'idle' && start !== undefined && stopReason && stopReason !== 'end_turn') {
        const id = store.sessions.get(sessionId)?.messages.slice(start)
          .reverse().find((message) => message.role === 'agent')?.id;
        if (id) store.setStopReason(sessionId, stopReason, id);
      }
    }
  }

  function isUnloadedSessionIgnoringTranscript(sessionId: string): boolean {
    const sess = sessionStore.getState().sessions.get(sessionId);
    if (sess?.isLoadingHistory || sess?.isSyncing) return false;
    for (const ws of acpStore.getState().workspaces.values()) {
      const meta = ws.sessions.get(sessionId);
      if (meta) return !meta.loaded;
    }
    return false;
  }

  function canAdvanceSyncCursor(sessionId: string): boolean {
    const sess = sessionStore.getState().sessions.get(sessionId);
    // During full/tail history reload (`isLoadingHistory`), updates may arrive
    // with out-of-order metadata seqs (e.g. latest `usage_update` alongside
    // earlier rounds); the authoritative final `syncCursor` is set once the
    // load RPC completes.
    if (sess?.isLoadingHistory) return false;
    // Never advance `syncCursor` past events that are still queued unapplied in
    // `hiddenTabBuffers` (e.g. a trailing `config_option_update` or `session_info`
    // arriving while the tab is hidden), otherwise draining the buffer on tab
    // resume would deduplicate and silently drop the entire buffered turn.
    if ((hiddenTabBuffers.get(sessionId)?.length ?? 0) > 0) return false;
    if (sess?.isSyncing) return true;
    for (const ws of acpStore.getState().workspaces.values()) {
      const meta = ws.sessions.get(sessionId);
      if (meta) return Boolean(meta.loaded);
    }
    return false;
  }

  function extractSyncMeta(raw: unknown): { epoch: string; generation: number; seq: number } | null {
    const val = (raw as { value?: { _meta?: { acpSync?: unknown } } } | null | undefined)?.value;
    const sync = val?._meta?.acpSync as
      | { epoch?: unknown; generation?: unknown; seq?: unknown }
      | undefined;
    if (
      sync &&
      typeof sync.epoch === 'string' &&
      sync.epoch &&
      typeof sync.generation === 'number' &&
      typeof sync.seq === 'number'
    ) {
      return { epoch: sync.epoch, generation: sync.generation, seq: sync.seq };
    }
    return null;
  }

  function isTranscriptBufferableWhileHidden(update: SessionEvent['update']): boolean {
    switch (update.type) {
      case 'message':
      case 'message_chunk':
      case 'tool_call':
      case 'tool_content':
      case 'plan':
      case 'plan_removed':
      case 'notice':
      case 'usage':
        return true;
      default:
        return false;
    }
  }

  function drainHiddenTabBuffer(sessionId: string): void {
    const queued = hiddenTabBuffers.get(sessionId);
    if (!queued || queued.length === 0) return;
    hiddenTabBuffers.delete(sessionId);
    for (const ev of queued) {
      applySessionEvent(ev);
    }
    flushSessionBatcher(sessionId);
  }

  function drainAllHiddenTabBuffers(): void {
    for (const sid of [...hiddenTabBuffers.keys()]) {
      drainHiddenTabBuffer(sid);
    }
  }

  const unsubSyncBuffer = registerSessionSyncBufferController({
    drainHidden: (sid) => {
      drainHiddenTabBuffer(sid);
    },
    begin: (sid) => {
      drainHiddenTabBuffer(sid);
      syncBuffers.set(sid, []);
    },
    commit: (sid) => {
      const queued = syncBuffers.get(sid);
      syncBuffers.delete(sid);
      if (!queued || queued.length === 0) return;
      for (const ev of queued) {
        applySessionEvent(ev);
      }
      flushSessionBatcher(sid);
    },
    discard: (sid) => {
      syncBuffers.delete(sid);
    },
  });

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
      drainAllHiddenTabBuffers();
    }
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const applySessionEvent = ({ sessionId, update, raw }: SessionEvent) => {
    const store = sessionStore.getState();
    const currentBeforeApply = store.sessions.get(sessionId);
    const incomingSync = extractSyncMeta(raw);
    if (incomingSync && !currentBeforeApply?.isLoadingHistory) {
      const existingCursor = currentBeforeApply?.syncCursor;
      if (
        existingCursor &&
        existingCursor.epoch === incomingSync.epoch &&
        existingCursor.generation === incomingSync.generation &&
        incomingSync.seq <= existingCursor.seq
      ) {
        // Deduplicate already-applied sequenced update (e.g. overlap between live
        // delivery and incremental sync replay).
        return;
      }
    }
    if (update.type === 'unhandled') {
      const rawObj = raw as {
        sessionUpdate?: string;
        toolCallId?: unknown;
        value?: { update?: { sessionUpdate?: string; toolCallId?: unknown } };
      } | null | undefined;
      if (update.name === '_acp_activity_update') {
        const rawActive =
          update.data && typeof update.data === 'object' && 'active' in update.data
            ? (update.data as { active?: unknown }).active
            : undefined;
        if (rawActive && typeof rawActive === 'object' && !Array.isArray(rawActive)) {
          const normalized: HostActivityMap = {};
          for (const [sid, val] of Object.entries(rawActive as Record<string, unknown>)) {
            if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
            const rec = val as Record<string, unknown>;
            normalized[sid] = {
              runningTasks: typeof rec.runningTasks === 'number' ? rec.runningTasks : 0,
              runningSubagents: typeof rec.runningSubagents === 'number' ? rec.runningSubagents : 0,
              activePrompt: Boolean(rec.activePrompt),
              ...(rec.pendingPermission ? { pendingPermission: true } : {}),
            };
          }
          emitHostActivityUpdate(normalized, agentId);
        }
        return;
      }
      const isPermissionResolved =
        update.name === '_acp_permission_resolved' ||
        rawObj?.sessionUpdate === '_acp_permission_resolved' ||
        rawObj?.value?.update?.sessionUpdate === '_acp_permission_resolved';
      if (isPermissionResolved) {
        const rawToolCallId =
          (update.data && typeof update.data === 'object' && 'toolCallId' in update.data
            ? (update.data as { toolCallId?: unknown }).toolCallId
            : undefined) ??
          rawObj?.toolCallId ??
          rawObj?.value?.update?.toolCallId;
        const toolCallId =
          typeof rawToolCallId === 'string' && rawToolCallId ? rawToolCallId : undefined;
        store.dismissPendingPermissionsLocally(sessionId, toolCallId);
        return;
      }
      const isSyncCursorAck =
        update.name === '_acp_sync_cursor' ||
        rawObj?.sessionUpdate === '_acp_sync_cursor' ||
        rawObj?.value?.update?.sessionUpdate === '_acp_sync_cursor';
      if (isSyncCursorAck) {
        if (incomingSync && canAdvanceSyncCursor(sessionId)) {
          store.ensureSession(sessionId);
          store.setSyncCursor(sessionId, {
            epoch: incomingSync.epoch,
            generation: incomingSync.generation,
            seq: incomingSync.seq,
            clientId: getClientTabId(),
          });
        }
        return;
      }
      store.ensureSession(sessionId);
      const isPromptFinished =
        update.name === '_acp_prompt_finished' ||
        rawObj?.sessionUpdate === '_acp_prompt_finished' ||
        rawObj?.value?.update?.sessionUpdate === '_acp_prompt_finished';
      if (isPromptFinished) {
        flushSessionBatcher(sessionId);
        store.commitPendingSteers(sessionId);
        const stopReason =
          (update.data && typeof update.data === 'object' && 'stopReason' in update.data
            ? (update.data as { stopReason?: unknown }).stopReason
            : undefined);
        if (typeof stopReason === 'string' && stopReason && stopReason !== 'end_turn') {
          store.setStopReason(sessionId, stopReason);
        }
        store.setIsStreaming(sessionId, false);
        return;
      }
      store.retainProtocolUpdate(sessionId, { sessionId, update, raw });
      return;
    }
    if (
      (update.type === 'message' ||
        update.type === 'message_chunk' ||
        update.type === 'tool_call' ||
        update.type === 'tool_content' ||
        update.type === 'plan' ||
        update.type === 'plan_removed' ||
        update.type === 'notice') &&
      isUnloadedSessionIgnoringTranscript(sessionId)
    ) {
      return;
    }
    store.ensureSession(sessionId);
    if (incomingSync && canAdvanceSyncCursor(sessionId)) {
      store.setSyncCursor(sessionId, {
        epoch: incomingSync.epoch,
        generation: incomingSync.generation,
        seq: incomingSync.seq,
        clientId: getClientTabId(),
      });
    }
    const snapshot = sessionStore.getState().sessions.get(sessionId)!;

    // CLI-style Steer timeline: keep pending steer prompts in the buffer bar
    // while prior tool calls/streaming finish, then commit them into `messages`
    // right before the next model step (new thought, new agent message after
    // prior tools complete or idle wait, new tool call, or usage update) so the
    // transcript renders clean alternating user -> agent turns.
    let committedSteers = false;
    if (snapshot.pendingSteers.length > 0 && !snapshot.isLoadingHistory) {
      const anyInitialToolRunning = snapshot.pendingSteers.some((st) =>
        st.activeToolCallIdsAtSend.some((tcId) => {
          const tc = snapshot.pendingToolCalls.get(tcId);
          return tc && (tc.status === 'pending' || tc.status === 'in_progress');
        }),
      );
      let shouldCommitSteers = false;
      if (update.type === 'tool_call') {
        const isPreExistingTool =
          snapshot.pendingToolCalls.has(update.toolCall.toolCallId) ||
          snapshot.pendingSteers.some((st) =>
            st.activeToolCallIdsAtSend.includes(update.toolCall.toolCallId),
          );
        // A brand-new tool call (e.g. `manage_task` invoked while a background
        // `run_command` stays `in_progress`) proves the model entered a new
        // ReAct step and has already absorbed the steer.
        if (!isPreExistingTool) {
          shouldCommitSteers = true;
        }
      } else if (
        (update.type === 'message' || update.type === 'message_chunk') &&
        (update.entity === 'thought' || update.entity === 'agent')
      ) {
        const lastMsg = snapshot.messages[snapshot.messages.length - 1];
        const lastPart = lastMsg?.parts[lastMsg.parts.length - 1];
        const lastMsgHasToolCall = Boolean(
          lastMsg?.parts.some((p) => p.type === 'tool_calls'),
        );
        const newProtocolMsg =
          update.messageId !== undefined &&
          lastMsg?.protocolMessageId !== undefined &&
          update.messageId !== lastMsg.protocolMessageId;
        const earliestSteerSentAt = snapshot.pendingSteers.reduce(
          (min, st) => Math.min(min, st.sentAt),
          Infinity,
        );
        const lastStreamAt = lastAgentStreamAtBySession.get(sessionId);
        // If the agent had already gone quiet before the steer was sent (e.g.
        // finished its reply and was waiting on a background task), any new
        // thought or agent message chunk is a fresh turn answering the steer.
        const agentWasIdleBeforeSteer =
          lastStreamAt === undefined || earliestSteerSentAt - lastStreamAt >= 1500;

        if (!anyInitialToolRunning) {
          const crossedToolBoundary = snapshot.pendingSteers.some(
            (st) => st.activeToolCallIdsAtSend.length > 0,
          );
          if (
            crossedToolBoundary ||
            update.entity === 'thought' ||
            lastMsgHasToolCall ||
            newProtocolMsg ||
            agentWasIdleBeforeSteer
          ) {
            shouldCommitSteers = true;
          }
        } else if (
          newProtocolMsg ||
          lastMsgHasToolCall ||
          (update.entity === 'thought' && lastPart?.type !== 'thought') ||
          agentWasIdleBeforeSteer
        ) {
          // Even when an initial tool remains `in_progress` (such as an async
          // background `run_command` task), a fresh thought, post-tool reply,
          // new protocol message, or response after an idle gap proves the
          // model woke up and started a new step for the steer.
          shouldCommitSteers = true;
        }
      } else if (update.type === 'usage' && !anyInitialToolRunning) {
        shouldCommitSteers = true;
      }
      if (shouldCommitSteers) {
        flushSessionBatcher(sessionId);
        clearMsgIdCache(sessionId, 'user', 'agent', 'thought');
        store.commitPendingSteers(sessionId);
        committedSteers = true;
      }
    }

    if (
      (update.type === 'message' || update.type === 'message_chunk') &&
      (update.entity === 'thought' || update.entity === 'agent')
    ) {
      lastAgentStreamAtBySession.set(sessionId, Date.now());
    }

    switch (update.type) {
      case 'message':
      case 'message_chunk': {
        const { entity, messageId } = update;
        const role = entity === 'user' ? 'user' : 'agent';
        const thought = entity === 'thought';
        if (update.type === 'message_chunk' && !update.replaceable) {
          clearMsgIdCache(sessionId, ...['user', 'agent', 'thought'].filter((key) => key !== entity));
          // In ACP v1 history replay, agents such as `agy acp` emit one
          // `user_message_chunk` per USER_INPUT step without a `messageId`.
          // If two user messages arrive back-to-back without an agent turn in
          // between (e.g. an initial prompt followed by a typo correction),
          // start a new user message once the current cached user message
          // already contains a text block, while still keeping `[image, text]`
          // blocks from the same user turn grouped together.
          if (entity === 'user' && !messageId) {
            const existingUserId = lastMsgIdBySession.get(sessionId)?.user;
            if (existingUserId) {
              const existingKey = makeBatchKey(existingUserId, 'user', 'content');
              const hasBatchedText = Boolean(batchers.get(sessionId)?.buffer.has(existingKey));
              const existingMsg = sessionStore
                .getState()
                .sessions.get(sessionId)
                ?.messages.find((m) => m.id === existingUserId);
              if (hasBatchedText || messageHasTextBlock(existingMsg)) {
                flushSessionBatcher(sessionId);
                clearMsgIdCache(sessionId, 'user');
              }
            }
          }
          if (entity === 'user' && messageId) {
            const isActivelyAssembling = lastMsgIdBySession.get(sessionId)?.user === messageId;
            if (!isActivelyAssembling) {
              const currentSess = sessionStore.getState().sessions.get(sessionId);
              const alreadyPresent = Boolean(
                currentSess &&
                  (currentSess.messages.some((m) => m.role === 'user' && m.id === messageId) ||
                    currentSess.pendingSteers.some((st) => st.id === messageId)),
              );
              if (alreadyPresent) {
                // Idempotent echo of a locally created optimistic user message / pending steer.
                break;
              }
            }
          }
          const id = resolveMsgId(sessionId, entity, messageId);
          if (isTextBlock(update.content)) {
            if (committedSteers) {
              // Apply the triggering chunk synchronously in the same event tick as
              // `commitPendingSteers` so React batches the steer-bar unmount, the
              // committed user bubble, and the first agent reply into one paint frame.
              if (thought) store.appendThought(sessionId, id, role, update.content);
              else store.appendContent(sessionId, id, role, update.content);
              if (messageId) {
                store.updateMessage(sessionId, id, { protocolMessageId: messageId });
              }
            } else {
              enqueueTextChunk(
                sessionId,
                id,
                role,
                thought ? 'thought' : 'content',
                update.content.text,
                messageId,
              );
            }
          } else {
            flushSessionBatcher(sessionId);
            if (thought) store.appendThought(sessionId, id, role, update.content);
            else store.appendContent(sessionId, id, role, update.content);
            if (messageId) {
              store.updateMessage(sessionId, id, { protocolMessageId: messageId });
            }
          }
          break;
        }
        flushSessionBatcher(sessionId);
        const id = JSON.stringify([entity, messageId]);
        if (update.type === 'message') {
          if (thought) store.replaceThought(sessionId, id, update.content);
          else store.replaceContent(sessionId, id, role, update.content);
        } else if (thought) store.appendThought(sessionId, id, role, update.content);
        else store.appendContent(sessionId, id, role, update.content);
        const previous = snapshot.messages.find((message) => message.id === id);
        if (!previous || update.type === 'message' && update._meta !== undefined) {
          store.updateMessage(sessionId, id, {
            protocolMessageId: messageId,
            ...(update.type === 'message' && { _meta: mergeMetadata(previous?._meta, update._meta) }),
          });
        }
        if (entity === 'user' && messageId !== undefined) store.observeSubmissionEcho(sessionId, messageId);
        break;
      }
      case 'foreground': {
        const { activity } = update;
        trackForeground(sessionId, activity);
        store.setForegroundActivity(sessionId, activity);
        break;
      }
      case 'tool_call': {
        flushSessionBatcher(sessionId);
        clearMsgIdCache(sessionId, 'user', 'agent', 'thought');
        const { toolCallId } = update.toolCall;
        const existing = snapshot.pendingToolCalls.get(toolCallId);
        const patch = toolCallPatch(update.toolCall);
        if (update.patchMetadata && patch._meta !== undefined) patch._meta = mergeMetadata(existing?._meta, patch._meta);
        if (existing || !update.create) store.updateToolCall(sessionId, toolCallId, patch);
        else store.upsertToolCall(sessionId, { title: 'Tool call', kind: 'other', status: 'pending', content: [], ...patch, toolCallId });
        const shouldExtractPlan =
          update.create ||
          update.toolCall.rawInput !== undefined ||
          !existing ||
          !extractStepsPlan(existing);
        if (shouldExtractPlan) {
          const mergedToolCall =
            sessionStore.getState().sessions.get(sessionId)?.pendingToolCalls.get(toolCallId) ??
            update.toolCall;
          const stepPlan = extractStepsPlan(mergedToolCall);
          if (stepPlan) {
            const prevPlan = sessionStore.getState().sessions.get(sessionId)?.plan ?? [];
            if (!plansEqual(prevPlan, stepPlan)) {
              store.setPlan(sessionId, stepPlan);
            }
          }
        }
        break;
      }
      case 'tool_content':
        flushSessionBatcher(sessionId);
        if (!snapshot.pendingToolCalls.has(update.toolCallId)) {
          store.upsertToolCall(sessionId, { toolCallId: update.toolCallId, title: 'Tool call', kind: 'other', status: 'in_progress', content: [] });
        }
        store.appendToolCallContent(sessionId, update.toolCallId, update.content);
        break;
      case 'plan':
        flushSessionBatcher(sessionId);
        clearMsgIdCache(sessionId, 'user', 'agent', 'thought');
        if (update.planId !== undefined) store.upsertPlan(sessionId, update.planId, update.entries, update.markdown, update.path);
        else store.setPlan(sessionId, update.entries);
        break;
      case 'plan_removed': store.removePlan(sessionId, update.planId); break;
      case 'terminal': {
        const previous = snapshot.terminals.get(update.terminal.terminalId);
        store.updateTerminal(sessionId, { ...update.terminal, _meta: mergeMetadata(previous?._meta, update.terminal._meta) });
        break;
      }
      case 'terminal_output': store.appendTerminalOutput(sessionId, update.terminalId, update.data); break;
      case 'config': store.setConfigOptions(sessionId, update.options); break;
      case 'commands':
        store.setAvailableCommands(sessionId, update.commands);
        if (agentId && update.commands.length > 0) {
          acpStore.getState().updateAgent(agentId, { availableCommands: update.commands });
        }
        break;
      case 'usage':
        store.setUsage(sessionId, update.patch ? {
          ...update.usage,
          cost: update.usage.cost === undefined ? snapshot.usage?.cost : update.usage.cost,
          _meta: mergeMetadata(snapshot.usage?._meta, update.usage._meta),
        } : update.usage);
        break;
      case 'session_info': {
        const updatePayload: { title?: string; updatedAt?: string } = {};
        if ('title' in update) updatePayload.title = update.title ?? undefined;
        if ('updatedAt' in update && update.updatedAt) {
          const existingMeta = (() => {
            for (const ws of acpStore.getState().workspaces.values()) {
              const found = ws.sessions.get(sessionId);
              if (found) return found;
            }
            return undefined;
          })();
          const existingMs = existingMeta?.updatedAt ? Date.parse(existingMeta.updatedAt) : NaN;
          const incomingMs = Date.parse(update.updatedAt);
          if (Number.isNaN(existingMs) || (!Number.isNaN(incomingMs) && incomingMs >= existingMs)) {
            updatePayload.updatedAt = update.updatedAt;
          }
        }
        if (Object.keys(updatePayload).length > 0) {
          acpStore.getState().updateSession(sessionId, updatePayload);
        }
        break;
      }
      case 'notice':
        flushSessionBatcher(sessionId);
        clearMsgIdCache(sessionId, 'user', 'agent', 'thought');
        store.addMessage(sessionId, { id: generateMsgId(), role: 'system', timestamp: Date.now(),
          parts: [{ type: 'notice', title: update.title, description: update.description, severity: update.severity }] });
        break;
      case 'subagent':
        if (update.subagent.state !== undefined) trackForeground(update.subagent.sessionId, update.subagent.state);
        store.updateSubagent(sessionId, update.subagent);
        break;
    }
  };

  const unsubSession = client.onSessionEvent((event) => {
    const syncQueue = syncBuffers.get(event.sessionId);
    if (syncQueue) {
      syncQueue.push(event);
      return;
    }

    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden' &&
      isTranscriptBufferableWhileHidden(event.update) &&
      !sessionStore.getState().sessions.get(event.sessionId)?.isLoadingHistory
    ) {
      if (isUnloadedSessionIgnoringTranscript(event.sessionId)) return;
      let q = hiddenTabBuffers.get(event.sessionId);
      if (!q) {
        q = [];
        hiddenTabBuffers.set(event.sessionId, q);
      }
      q.push(event);
      if (q.length >= MAX_HIDDEN_TAB_BUFFERED_EVENTS) {
        drainHiddenTabBuffer(event.sessionId);
      }
      return;
    }

    // Drain any hidden-tab transcript buffer BEFORE applying any non-buffered
    // lifecycle/metadata event (such as `_acp_prompt_finished` or `config`),
    // so transcript chunks, `stopReason`, queued follow-ups, and `syncCursor`
    // stay strictly in protocol order.
    if (hiddenTabBuffers.has(event.sessionId)) {
      drainHiddenTabBuffer(event.sessionId);
    }

    applySessionEvent(event);
  });

  const unsubClose = client.onClose(() => {
    drainAllHiddenTabBuffers();
    const store = sessionStore.getState();
    for (const sessionId of activeForeground.keys()) store.setForegroundState(sessionId, 'unconfirmed');
    activeForeground.clear();
  });

  return () => {
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    unsubSyncBuffer();
    unsubResetHook();
    unsubClose();
    unsubSession();
    drainAllHiddenTabBuffers();
    syncBuffers.clear();
    destroyAllBatchers();
  };
}

export function createAcpProvider(
  options: MultiAgentProviderOptions,
  host: AcpHost = {},
): MultiAgentProviderInstance {
  const { agents = [] } = options;
  const scopedClientRegistry = new Map<string, AcpClient>();
  const scopedConfigRegistry = new Map<string, AgentConfig>();
  const scopedCleanupFns = new Map<string, () => void>();
  let permissionIdCounter = 0;

  function scopedSetupPermissionHandler(client: AcpClient): () => void {
    // Sessions for which THIS client currently has a pending permission
    // request, so `onClose` can reject exactly its own outstanding requests
    // without scanning every session in the store.
    const pendingPermissionSessions = new Set<string>();

    client.setPermissionHandler((req, signal) => {
      const sessStore = sessionStore.getState();
      return new Promise<PermissionResponse>((resolve) => {
        let settled = false;
        const dismiss = () => {
          permissionReq.reject();
          sessionStore.getState().removePermissionRequest(req.sessionId, permissionReq.id);
        };
        const cleanup = () => {
          signal?.removeEventListener('abort', dismiss);
        };
        const permissionReq: PermissionRequest = {
          id: `perm_${++permissionIdCounter}`,
          sessionId: req.sessionId,
          toolCall: req.toolCall,
          title: req.title,
          description: req.description,
          subject: req.subject,
          options: req.options,
          resolve: (optionId: string) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ outcome: { outcome: 'selected', optionId } });
          },
          reject: () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ outcome: { outcome: 'cancelled' } });
          },
        };
        sessStore.ensureSession(req.sessionId);
        sessStore.addPermissionRequest(req.sessionId, permissionReq);
        pendingPermissionSessions.add(req.sessionId);
        signal?.addEventListener('abort', dismiss, { once: true });
        if (signal?.aborted) dismiss();
      });
    });

    // When the agent connection drops (process died, transport closed, …) any
    // permission request still awaiting a user response can NEVER be answered —
    // the SDK aborts the inbound `session/request_permission` responder on
    // close. Reject those Promises now (→ `cancelled` outcome) and clear them
    // from the store so neither the Promise nor the stale dialog leaks. Without
    // this, the Promise pins the SDK responder forever and the dialog persists.
    const unsubClose = client.onClose(() => {
      const sessStore = sessionStore.getState();
      for (const sid of pendingPermissionSessions) {
        sessStore.rejectAllPermissions(sid);
      }
      pendingPermissionSessions.clear();
    });

    return unsubClose;
  }

  let destroyed = false;
  const connectEpochByAgent = new Map<string, number>();

  function isCurrentAgentAttempt(agentId: string, epoch: number): boolean {
    return !destroyed && connectEpochByAgent.get(agentId) === epoch;
  }

  async function connectAgent(config: AgentConfig): Promise<boolean> {
    if (destroyed) return false;
    const epoch = (connectEpochByAgent.get(config.id) ?? 0) + 1;
    connectEpochByAgent.set(config.id, epoch);

    // Tear down any prior connection for this agent before replacing it.
    const oldCleanup = scopedCleanupFns.get(config.id);
    if (oldCleanup) {
      oldCleanup();
      scopedCleanupFns.delete(config.id);
    }
    const oldClient = scopedClientRegistry.get(config.id);
    if (oldClient) {
      oldClient.disconnect();
      scopedClientRegistry.delete(config.id);
    }

    scopedConfigRegistry.set(config.id, config);
    const client = new AcpClient(host, config.id);

    // Register client immediately so getClient works during connection
    scopedClientRegistry.set(config.id, client);

    // Status handler
    const unsubStatus = client.onStatusChange((status) => {
      if (!isCurrentAgentAttempt(config.id, epoch)) return;
      acpStore.getState().updateAgent(config.id, { status });
    });

    // Session update handler
    const unsubSession = setupSessionUpdateHandler(client, config.id);

    // Permission handler (also wires the `onClose` reject-all cleanup)
    const unsubPermission = scopedSetupPermissionHandler(client);

    const cleanup = () => {
      unsubStatus();
      unsubSession();
      unsubPermission();
    };
    scopedCleanupFns.set(config.id, cleanup);

    const teardownThisAttempt = () => {
      cleanup();
      if (scopedCleanupFns.get(config.id) === cleanup) {
        scopedCleanupFns.delete(config.id);
      }
      client.disconnect();
      if (scopedClientRegistry.get(config.id) === client) {
        scopedClientRegistry.delete(config.id);
      }
    };

    try {
      // Connect and initialize
      await client.connect(config.transport, config.protocol);
      if (!isCurrentAgentAttempt(config.id, epoch)) {
        teardownThisAttempt();
        return false;
      }
      const initRes = await client.initialize(config.clientInfo);
      if (!isCurrentAgentAttempt(config.id, epoch)) {
        teardownThisAttempt();
        return false;
      }

      const bridgeMeta = (
        initRes._meta as { acpBridge?: { epoch?: unknown; incrementalSync?: unknown } } | null | undefined
      )?.acpBridge;
      if (bridgeMeta?.incrementalSync === true && typeof client.extNotification === 'function') {
        void client.extNotification('_acp/client/register', { clientId: getClientTabId() }).catch(() => {});
      }

      acpStore.getState().updateAgent(config.id, {
        agentInfo: client.agentInfo,
        capabilities: client.capabilities,
        status: 'connected',
        authMethods: initRes.authMethods ?? [],
        protocolVersion: client.protocolVersion ?? undefined,
        hasSession: client.hasSession,
      });

      if (!acpStore.getState().agents.get(config.id)?.configOptions?.length) {
        void probeAgentConfigOptions(client, config.id);
      }

      console.log(`Agent ${config.id} connected successfully.`);
      return true;
    } catch (err) {
      teardownThisAttempt();
      if (isCurrentAgentAttempt(config.id, epoch)) {
        acpStore.getState().updateAgent(config.id, { status: 'error' });
      }
      throw err;
    }
  }

  let ready = false;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const fn of listeners) fn();
  }

  // Auto-refresh sessions when new workspaces are added
  const knownCwds = new Set<string>(acpStore.getState().workspaces.keys());
  const listedCwdsByAgent = new Map<string, Set<string>>();

  function getListedSet(agentId: string): Set<string> {
    let set = listedCwdsByAgent.get(agentId);
    if (!set) {
      set = new Set<string>();
      listedCwdsByAgent.set(agentId, set);
    }
    return set;
  }

  function refreshWorkspaceSessions(cwd: string): void {
    if (acpStore.getState().workspaces.get(cwd)?.internal) return;
    for (const [agentId, client] of scopedClientRegistry) {
      if (!client.hasSession && !client.capabilities?.sessionCapabilities?.list) continue;
      const listed = getListedSet(agentId);
      if (listed.has(cwd)) continue;
      listed.add(cwd);
      client.listSessions(undefined, cwd).then((res) => {
        if (destroyed || scopedClientRegistry.get(agentId) !== client) return;
        acpStore.getState().setSessions(res.sessions, agentId, cwd);
        if (res.nextCursor != null) {
          acpStore.getState().appendSessions([], agentId, cwd, res.nextCursor);
        }
      }).catch(() => {
        if (destroyed || scopedClientRegistry.get(agentId) !== client) return;
        listed.delete(cwd);
      });
    }
  }

  function prioritizedKnownCwds(): string[] {
    const state = acpStore.getState();
    const activeSid = state.activeSessionId;
    let activeCwd: string | null = null;
    if (activeSid) {
      for (const [cwd, ws] of state.workspaces) {
        if (ws.sessions.has(activeSid)) {
          activeCwd = cwd;
          break;
        }
      }
    }
    const ordered: string[] = [];
    if (activeCwd && knownCwds.has(activeCwd) && !state.workspaces.get(activeCwd)?.internal) {
      ordered.push(activeCwd);
    }
    for (const cwd of knownCwds) {
      if (cwd !== activeCwd && !state.workspaces.get(cwd)?.internal) ordered.push(cwd);
    }
    return ordered;
  }

  // Register all agents in store and connect them in parallel
  for (const config of agents) {
    acpStore.getState().addAgent({
      id: config.id,
      name: config.name,
      status: 'connecting',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
  }

  // Connect all agents
  Promise.allSettled(agents.map((config) =>
    connectAgent(config).catch((err) => {
      console.error(`Agent ${config.id} connection failed:`, err);
    })
  )).then(() => {
    if (destroyed) return;
    ready = true;
    notify();
    // Refresh sessions for all existing workspaces once agents are connected,
    // prioritizing the active session's workspace first.
    for (const cwd of prioritizedKnownCwds()) {
      refreshWorkspaceSessions(cwd);
    }
  }).catch((err) => {
    console.error('Error during agents connection:', err);
  });

  const unsubWorkspace = acpStore.subscribe((state) => {
    // Detect newly added user-visible workspaces (internal workspaces manage
    // their own session lifecycle and are excluded from auto-listing).
    for (const [cwd, ws] of state.workspaces) {
      if (ws.internal) continue;
      if (!knownCwds.has(cwd)) {
        knownCwds.add(cwd);
        if (ready) {
          refreshWorkspaceSessions(cwd);
        }
      }
    }
    // Detect removed or newly-marked-internal workspaces
    for (const cwd of knownCwds) {
      const ws = state.workspaces.get(cwd);
      if (!ws || ws.internal) {
        knownCwds.delete(cwd);
        for (const listed of listedCwdsByAgent.values()) {
          listed.delete(cwd);
        }
      }
    }
  });

  async function addAgent(config: AgentConfig): Promise<void> {
    acpStore.getState().addAgent({
      id: config.id,
      name: config.name,
      status: 'connecting',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });

    const connected = await connectAgent(config);
    if (!connected || destroyed) return;

    // A newly-connected agent may own sessions in workspaces that already
    // exist — the initial batch refresh (run once after the prop agents
    // connected) and the per-workspace refresh (run when a workspace is
    // added) both predate this agent, so its sessions for existing
    // workspaces would otherwise never load. Mirror that refresh here for
    // every known workspace, scoped to just this agent (the per-cwd helper
    // iterates all agents, but its "skip if this agent already has sessions
    // in this workspace" guard makes it a no-op for the already-loaded ones).
    const client = scopedClientRegistry.get(config.id);
    if (client?.hasSession || client?.capabilities?.sessionCapabilities?.list) {
      const listed = getListedSet(config.id);
      for (const cwd of prioritizedKnownCwds()) {
        listed.add(cwd);
        client.listSessions(undefined, cwd).then((res) => {
          if (destroyed || scopedClientRegistry.get(config.id) !== client) return;
          acpStore.getState().setSessions(res.sessions, config.id, cwd);
          if (res.nextCursor != null) {
            acpStore.getState().appendSessions([], config.id, cwd, res.nextCursor);
          }
        }).catch((err) => {
          if (destroyed || scopedClientRegistry.get(config.id) !== client) return;
          listed.delete(cwd);
          console.error(`Agent ${config.id} session list failed for ${cwd}:`, err);
        });
      }
    }
  }

  async function removeAgent(agentId: string): Promise<void> {
    const client = scopedClientRegistry.get(agentId);
    if (client) {
      client.disconnect();
      scopedClientRegistry.delete(agentId);
    }

    const cleanup = scopedCleanupFns.get(agentId);
    if (cleanup) {
      cleanup();
      scopedCleanupFns.delete(agentId);
    }
    connectEpochByAgent.delete(agentId);
    scopedConfigRegistry.delete(agentId);
    listedCwdsByAgent.delete(agentId);

    acpStore.getState().removeAgent(agentId);
    // The agent's skill catalog (skillStore.skillsByAgent) is per-agent and
    // not cleaned by acpStore.removeAgent — drop it here so the Map doesn't
    // grow unbounded as agents are added and removed over time.
    skillStore.getState().removeAgentSkills(agentId);
  }

  async function reconnectAgent(agentId: string, options?: ReconnectAgentOptions): Promise<void> {
    if (destroyed) return;
    const config = scopedConfigRegistry.get(agentId);
    if (!config) return;

    const initialQueuedSessionIds = new Set<SessionId>();
    for (const [sid, data] of sessionStore.getState().sessions) {
      if (data.queuedMessages.length > 0) {
        initialQueuedSessionIds.add(sid);
      }
    }

    // Old transport/socket subscriptions are gone; force non-reloaded sessions
    // to run `session/load` again when selected so bridge subscriptions &
    // pending permissions re-attach cleanly.
    acpStore.getState().markSessionsUnloaded(undefined, agentId);
    acpStore.getState().updateAgent(agentId, { status: 'connecting' });
    const connected = await connectAgent(config);
    if (!connected || destroyed) return;

    rebindAllQueuedPromptClients((id) => scopedClientRegistry.get(id));

    const client = scopedClientRegistry.get(agentId);
    if (client?.hasSession || client?.capabilities?.sessionCapabilities?.list) {
      const listed = getListedSet(agentId);
      listed.clear();
      for (const cwd of prioritizedKnownCwds()) {
        listed.add(cwd);
        client.listSessions(undefined, cwd).then((res) => {
          if (destroyed || scopedClientRegistry.get(agentId) !== client) return;
          const preserveIds = new Set<SessionId>(options?.preserveSessionIds);
          for (const sid of initialQueuedSessionIds) {
            preserveIds.add(sid);
          }
          for (const [sid, data] of sessionStore.getState().sessions) {
            if (data.queuedMessages.length > 0) {
              preserveIds.add(sid);
            }
          }
          acpStore.getState().setSessions(
            res.sessions,
            agentId,
            cwd,
            preserveIds.size > 0 ? preserveIds : undefined,
          );
          if (res.nextCursor != null) {
            acpStore.getState().appendSessions([], agentId, cwd, res.nextCursor);
          }
        }).catch(() => {
          if (destroyed || scopedClientRegistry.get(agentId) !== client) return;
          listed.delete(cwd);
        });
      }
    }
  }

  return {
    get ready() { return ready; },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    destroy() {
      destroyed = true;
      connectEpochByAgent.clear();
      unsubWorkspace();
      for (const [, client] of scopedClientRegistry) client.disconnect();
      for (const [, cleanup] of scopedCleanupFns) cleanup();
      scopedCleanupFns.clear();
      scopedClientRegistry.clear();
      scopedConfigRegistry.clear();
      listeners.clear();
      // handlers 自动随闭包释放，无需手动清空
    },
    getClient: (agentId: string) => scopedClientRegistry.get(agentId) ?? null,
    addAgent,
    removeAgent,
    reconnectAgent,
  };
}
