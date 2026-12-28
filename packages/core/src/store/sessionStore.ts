import { createStore } from 'zustand/vanilla';
import type { AgentTerminalState, Message, ToolCallState, PermissionRequest, QueuedMessage, PendingSteerMessage, ForegroundState, PromptSubmission, SubmissionState, SessionSnapshotData } from '../types';
import type { SessionId, ContentBlock, StopReason, PlanEntry, UsageUpdate, SessionConfigOption, AvailableCommand, ToolCallContent,
  ForegroundActivity, Subagent, SessionEvent, SessionSyncCursor, TurnIndexEntry } from '../types';
import { generateId } from '../utils/id';
import {
  appendPartBlockToMessages,
  applyToolCallPatchesToMessages,
  attachToolCallToMessages,
  mergeToolCallPatch,
  mergeToolCallState,
  removePlanFromMessages,
  replaceToolCallInMessages,
  upsertPlanInMessages,
} from '../utils/replayUpdates';
import { mergeMetadata } from '../protocol/metadata';

function stampUnindexedMessageRounds(messages: Message[], startRound: number): Message[] {
  if (messages.length === 0) return messages;
  let roundIdx = startRound;
  let started = false;
  let changed = false;
  const out: Message[] = new Array(messages.length);
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'user') {
      if (started) {
        roundIdx = msg.roundIndex !== undefined ? msg.roundIndex : roundIdx + 1;
      } else {
        started = true;
        if (msg.roundIndex !== undefined) roundIdx = msg.roundIndex;
      }
    } else {
      if (!started) started = true;
      if (msg.roundIndex !== undefined) roundIdx = msg.roundIndex;
    }
    if (msg.roundIndex === undefined) {
      changed = true;
      out[i] = { ...msg, roundIndex: roundIdx };
    } else {
      out[i] = msg;
    }
  }
  return changed ? out : messages;
}

export interface SessionData {
  messages: Message[];
  isStreaming: boolean;
  isLoadingHistory: boolean;
  isSyncing: boolean;
  syncCursor: SessionSyncCursor | null;
  /** Lightweight full-session turn index supplied by tail-first bridge loads. */
  turnIndex: TurnIndexEntry[];
  /** First global round index currently present in `messages` (0 when full history loaded). */
  loadedFromRound: number;
  foregroundState: ForegroundState;
  foregroundError: string | null;
  foreground: ForegroundActivity;
  subagents: Map<string, Subagent>;
  /** Last native event for every informational/unknown update kind. */
  protocolUpdates: Map<string, SessionEvent>;
  submissions: Map<string, PromptSubmission>;
  pendingToolCalls: Map<string, ToolCallState>;
  /**
   * `tool_call_update` patches received before their creating `tool_call` (e.g.
   * when tail-first history loads a later round before the earlier round that
   * launched a background command). Reconciled automatically on prepend/upsert.
   */
  orphanedToolCallUpdates: Map<string, Partial<ToolCallState>>;
  pendingPermissions: PermissionRequest[];
  plan: PlanEntry[];
  usage: UsageUpdate | null;
  configOptions: SessionConfigOption[];
  availableCommands: AvailableCommand[];
  queuedMessages: QueuedMessage[];
  pendingSteers: PendingSteerMessage[];
  queuePaused: boolean;
  terminals: Map<string, AgentTerminalState>;
}

export interface SessionStoreState {
  sessions: Map<SessionId, SessionData>;

  ensureSession: (id: SessionId) => void;
  removeSession: (id: SessionId) => void;
  resetSession: (id: SessionId) => void;
  resetSessionForReload: (id: SessionId, options?: { isLoadingHistory?: boolean }) => void;

  addMessage: (sessionId: SessionId, msg: Message) => void;
  updateMessage: (sessionId: SessionId, id: string, update: Partial<Message>) => void;
  appendContent: (sessionId: SessionId, messageId: string, role: Message['role'], block: ContentBlock) => void;
  appendThought: (sessionId: SessionId, messageId: string, role: Message['role'], block: ContentBlock) => void;
  replaceContent: (sessionId: SessionId, messageId: string, role: Message['role'], content: ContentBlock[] | null | undefined) => void;
  replaceThought: (sessionId: SessionId, messageId: string, content: ContentBlock[] | null | undefined) => void;
  setIsStreaming: (sessionId: SessionId, v: boolean) => void;
  setIsLoadingHistory: (sessionId: SessionId, v: boolean) => void;
  setIsSyncing: (sessionId: SessionId, v: boolean) => void;
  setSyncCursor: (sessionId: SessionId, cursor: SessionSyncCursor | null) => void;
  setWindowedHistoryMeta: (
    sessionId: SessionId,
    meta: { turnIndex: TurnIndexEntry[]; loadedFromRound: number },
  ) => void;
  prependHistoricalMessages: (
    sessionId: SessionId,
    messages: Message[],
    newLoadedFromRound: number,
    extraOrphanToolCallUpdates?: ReadonlyMap<string, Partial<ToolCallState>>,
  ) => void;
  hydrateSessionSnapshot: (sessionId: SessionId, snapshot: SessionSnapshotData) => boolean;
  setForegroundState: (sessionId: SessionId, state: ForegroundState, error?: string | null) => void;
  setForegroundActivity: (sessionId: SessionId, activity: ForegroundActivity) => void;
  updateSubagent: (sessionId: SessionId, subagent: Subagent) => void;
  retainProtocolUpdate: (sessionId: SessionId, event: SessionEvent) => void;
  addSubmission: (sessionId: SessionId, submission: PromptSubmission) => void;
  settleSubmission: (sessionId: SessionId, id: string, state: SubmissionState) => void;
  observeSubmissionEcho: (sessionId: SessionId, messageId: string) => void;
  disconnectSubmissions: (sessionId: SessionId, submissionIds: ReadonlySet<string>) => void;
  dismissSubmission: (sessionId: SessionId, id: string) => void;
  setStopReason: (sessionId: SessionId, r: StopReason, messageId?: string) => void;
  upsertToolCall: (sessionId: SessionId, tc: ToolCallState) => void;
  updateToolCall: (sessionId: SessionId, id: string, update: Partial<ToolCallState>) => void;
  appendToolCallContent: (sessionId: SessionId, id: string, block: ToolCallContent) => void;
  addPermissionRequest: (sessionId: SessionId, req: PermissionRequest) => void;
  removePermissionRequest: (sessionId: SessionId, requestId?: string) => void;
  /**
   * Reject every still-pending permission Promise for a session and clear the
   * queue. Used on session removal/reset and on agent disconnect so the agent's
   * `session/request_permission` RPC never hangs waiting for a response that
   * will never arrive — the unresolved Promise would otherwise leak forever
   * (it pins the SDK `RequestResponder` and leaves a stale dialog in the UI).
   */
  rejectAllPermissions: (sessionId: SessionId) => void;
  /**
   * Locally dismiss matching pending permission(s) for a session WITHOUT
   * invoking `reject()` / sending `{ outcome: 'cancelled' }` over the wire.
   * Used when another tab/client already resolved the permission (notified via
   * `_acp/permission_resolved`). When `toolCallId` is omitted, clears all
   * pending permissions for `sessionId`.
   */
  dismissPendingPermissionsLocally: (sessionId: SessionId, toolCallId?: string) => void;
  setPlan: (sessionId: SessionId, entries: PlanEntry[]) => void;
  upsertPlan: (sessionId: SessionId, planId: string, entries: PlanEntry[], markdown?: string, path?: string | null) => void;
  removePlan: (sessionId: SessionId, planId: string) => void;
  setUsage: (sessionId: SessionId, usage: UsageUpdate) => void;
  setConfigOptions: (sessionId: SessionId, configOptions: SessionConfigOption[]) => void;
  setAvailableCommands: (sessionId: SessionId, commands: AvailableCommand[]) => void;
  setPartExpanded: (sessionId: SessionId, messageId: string, partIndex: number, expanded: boolean) => void;
  setToolCallExpanded: (sessionId: SessionId, toolCallId: string, expanded: boolean) => void;
  enqueueMessage: (sessionId: SessionId, msg: QueuedMessage) => void;
  dequeueMessage: (sessionId: SessionId, queuedId: string) => void;
  /** Remove and return the target queued message and every message after it (FIFO order). */
  dequeueMessagesFrom: (sessionId: SessionId, queuedId: string) => QueuedMessage[];
  /** Remove and return the head of the queue (FIFO). Returns undefined when empty. */
  shiftQueuedMessage: (sessionId: SessionId) => QueuedMessage | undefined;
  /** Remove and return all queued messages (FIFO). Returns an empty array when none. */
  drainQueuedMessages: (sessionId: SessionId) => QueuedMessage[];
  setQueuePaused: (sessionId: SessionId, paused: boolean) => void;
  addPendingSteer: (sessionId: SessionId, msg: PendingSteerMessage) => void;
  removePendingSteer: (sessionId: SessionId, steerId: string) => void;
  /** Commit pending steer message(s) into `messages` (as user bubbles) and remove them from `pendingSteers`. */
  commitPendingSteers: (sessionId: SessionId, onlySteerId?: string) => PendingSteerMessage[];
  updateTerminal: (sessionId: SessionId, update: AgentTerminalState) => void;
  appendTerminalOutput: (sessionId: SessionId, terminalId: string, data: string) => void;
}

function createSessionData(): SessionData {
  return {
    messages: [],
    isStreaming: false,
    isLoadingHistory: false,
    isSyncing: false,
    syncCursor: null,
    turnIndex: [],
    loadedFromRound: 0,
    foregroundState: 'idle',
    foregroundError: null,
    foreground: { state: 'idle' },
    subagents: new Map(),
    protocolUpdates: new Map(),
    submissions: new Map(),
    pendingToolCalls: new Map(),
    orphanedToolCallUpdates: new Map(),
    pendingPermissions: [],
    plan: [],
    usage: null,
    configOptions: [],
    availableCommands: [],
    queuedMessages: [],
    pendingSteers: [],
    queuePaused: false,
    terminals: new Map(),
  };
}

function applyForegroundActivity(data: SessionData, activity: ForegroundActivity): SessionData {
  const state = activity.state;
  const error = activity.stopReason === 'error' ? activity.error?.message ?? 'Agent work failed' : undefined;
  return {
    ...data,
    // State metadata belongs to this snapshot, unlike entity metadata patches.
    foreground: { ...activity },
    foregroundState: state === 'idle' || state === 'running' || state === 'requires_action' || state === 'unconfirmed' ? state : 'unknown',
    isStreaming: state === 'running' || state === 'requires_action',
    foregroundError: error ?? null,
  };
}

/** A child's direct report and its parent mirror describe the same snapshot. */
function withForegroundActivity(sessions: Map<SessionId, SessionData>, sessionId: SessionId, activity: ForegroundActivity | null): Map<SessionId, SessionData> {
  const next = new Map(sessions);
  next.set(sessionId, applyForegroundActivity(sessions.get(sessionId) ?? createSessionData(), activity ?? { state: 'unconfirmed' }));
  for (const [parentId, parent] of next) {
    const child = parent.subagents.get(sessionId);
    if (!child) continue;
    const subagents = new Map(parent.subagents);
    subagents.set(sessionId, { ...child, state: activity });
    next.set(parentId, { ...parent, subagents });
  }
  return next;
}

/**
 * Settle every pending permission Promise for a session (reject → `cancelled`),
 * then return the emptied queue so the caller can store it. A bare
 * `pendingPermissions` reference is read directly off `SessionData` and may be
 * `undefined` when the session was never ensured — the guard makes this safe.
 * Side-effect-only (Promise rejection); must run OUTSIDE a Zustand `set`
 * reducer to keep the reducer referentially clean.
 */
function rejectPendingPermissions(reqs: PermissionRequest[] | undefined): PermissionRequest[] {
  if (!reqs || reqs.length === 0) return [];
  for (const req of reqs) {
    try {
      req.reject();
    } catch {
      // A misbehaving reject callback must not block cleanup of the rest.
    }
  }
  return [];
}

function decodeBase64(value: string | null | undefined): Uint8Array {
  if (!value) return new Uint8Array();
  try {
    if (typeof globalThis.atob === 'function') {
      const decoded = globalThis.atob(value);
      return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
    }
    const nodeBuffer = (globalThis as typeof globalThis & {
      Buffer?: { from(value: string, encoding: string): Uint8Array };
    }).Buffer;
    return nodeBuffer ? new Uint8Array(nodeBuffer.from(value, 'base64')) : new Uint8Array();
  } catch {
    // Invalid agent output must not break processing of later session updates.
    return new Uint8Array();
  }
}

function concatBytes(previous: Uint8Array | undefined, next: Uint8Array): Uint8Array {
  if (!previous?.length) return next;
  const result = new Uint8Array(previous.length + next.length);
  result.set(previous);
  result.set(next, previous.length);
  return result;
}

export const sessionStore = createStore<SessionStoreState>((set) => ({
  sessions: new Map(),

  ensureSession: (id) =>
    set((s) => {
      if (s.sessions.has(id)) return s;
      const next = new Map(s.sessions);
      next.set(id, createSessionData());
      return { sessions: next };
    }),

  removeSession: (id) => {
    // Reject any still-pending permission Promises BEFORE dropping the entry —
    // otherwise the agent's `session/request_permission` RPC hangs forever
    // (the Promise was created in `setupPermissionHandler` and only settles on
    // user Allow/Deny; a removal would orphan it). Pure side-effect, done
    // outside the reducer to keep `set` referentially clean.
    rejectPendingPermissions(sessionStore.getState().sessions.get(id)?.pendingPermissions);
    set((s) => {
      const next = new Map(s.sessions);
      next.delete(id);
      return { sessions: next };
    });
  },

  resetSession: (id) => {
    // Same rationale as `removeSession`: reset drops the pending queue, so
    // reject first to unblock any in-flight `request_permission` call.
    rejectPendingPermissions(sessionStore.getState().sessions.get(id)?.pendingPermissions);
    set((s) => {
      const next = new Map(s.sessions);
      next.set(id, createSessionData());
      return { sessions: next };
    });
  },

  resetSessionForReload: (id, options) => {
    // Clear local pendingPermissions WITHOUT calling `rejectPendingPermissions`
    // so reloading a session never sends `{ outcome: 'cancelled' }` over the
    // wire for an active permission prompt (the bridge will re-flush live
    // pending permissions or another tab may answer it). Preserve user-queued
    // follow-up messages so reload/reconnect never wipes unsent prompts.
    set((s) => {
      const existing = s.sessions.get(id);
      const next = new Map(s.sessions);
      const fresh = createSessionData();
      if (existing && existing.queuedMessages.length > 0) {
        fresh.queuedMessages = [...existing.queuedMessages];
        fresh.queuePaused = existing.queuePaused;
      }
      if (options?.isLoadingHistory) {
        fresh.isLoadingHistory = true;
      }
      next.set(id, fresh);
      return { sessions: next };
    });
  },

  addMessage: (sessionId, msg) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, messages: [...data.messages, msg] });
      return { sessions: next };
    }),

  updateMessage: (sessionId, id, update) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...data,
        messages: data.messages.map((m) => (m.id === id ? { ...m, ...update } : m)),
      });
      return { sessions: next };
    }),

  appendContent: (sessionId, messageId, role, block) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const messages = appendPartBlockToMessages(
        data.messages,
        messageId,
        role,
        'content',
        block,
        Date.now(),
      );
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, messages });
      return { sessions: next };
    }),

  appendThought: (sessionId, messageId, role, block) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const messages = appendPartBlockToMessages(
        data.messages,
        messageId,
        role,
        'thought',
        block,
        Date.now(),
      );
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, messages });
      return { sessions: next };
    }),

  replaceContent: (sessionId, messageId, role, content) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const existingIndex = data.messages.findIndex((m) => m.id === messageId);
      const messages = [...data.messages];
      if (content === undefined && existingIndex >= 0) return s;
      if (existingIndex < 0) {
        messages.push({
          id: messageId,
          role,
          parts: content == null ? [] : [{ type: 'content', content }],
          timestamp: Date.now(),
        });
      } else {
        const message = data.messages[existingIndex];
        const contentPart: Extract<Message['parts'][number], { type: 'content' }> | null = content == null ? null : { type: 'content', content };
        const parts: Message['parts'] = message.parts.filter((part) => part.type !== 'content');
        const firstContentIndex = message.parts.findIndex((part) => part.type === 'content');
        if (contentPart) parts.splice(Math.min(firstContentIndex < 0 ? parts.length : firstContentIndex, parts.length), 0, contentPart);
        messages[existingIndex] = { ...message, parts };
      }
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, messages });
      return { sessions: next };
    }),

  replaceThought: (sessionId, messageId, content) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const idx = data.messages.findIndex((m) => m.id === messageId);
      if (content === undefined && idx >= 0) return s;
      const messages = [...data.messages];
      if (idx < 0) {
        messages.push({
          id: messageId,
          role: 'agent',
          parts: content == null ? [] : [{ type: 'thought', thought: content }],
          timestamp: Date.now(),
        });
      } else {
        const message = messages[idx];
        const thoughtPart: Extract<Message['parts'][number], { type: 'thought' }> | null = content == null ? null : { type: 'thought', thought: content };
        const parts: Message['parts'] = message.parts.filter((part) => part.type !== 'thought');
        const firstThoughtIndex = message.parts.findIndex((part) => part.type === 'thought');
        if (thoughtPart) parts.splice(Math.min(firstThoughtIndex < 0 ? parts.length : firstThoughtIndex, parts.length), 0, thoughtPart);
        messages[idx] = { ...message, parts };
      }
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, messages });
      return { sessions: next };
    }),

  setForegroundState: (sessionId, state, error) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = withForegroundActivity(s.sessions, sessionId, { state });
      if (error !== undefined) next.set(sessionId, { ...next.get(sessionId)!, foregroundError: error });
      return { sessions: next };
    }),

  setForegroundActivity: (sessionId, activity) =>
    set((s) => {
      if (!s.sessions.has(sessionId)) return s;
      return { sessions: withForegroundActivity(s.sessions, sessionId, activity) };
    }),

  updateSubagent: (sessionId, subagent) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const subagents = new Map(data.subagents);
      const previous = subagents.get(subagent.sessionId);
      subagents.set(subagent.sessionId, { ...previous, ...subagent, _meta: mergeMetadata(previous?._meta, subagent._meta) });
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, subagents });
      return { sessions: subagent.state === undefined ? next : withForegroundActivity(next, subagent.sessionId, subagent.state) };
    }),

  retainProtocolUpdate: (sessionId, event) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data || event.update.type !== 'unhandled') return s;
      const protocolUpdates = new Map(data.protocolUpdates);
      protocolUpdates.set(event.update.name, event);
      // Extensions are not a second unbounded event log.
      if (protocolUpdates.size > 64) protocolUpdates.delete(protocolUpdates.keys().next().value!);
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, protocolUpdates });
      return { sessions: next };
    }),

  addSubmission: (sessionId, submission) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const submissions = new Map(data.submissions);
      // Keep unresolved/recoverable submissions, but not an unbounded receipt log.
      for (const [id, record] of submissions) {
        if (record.state.status === 'completed' || record.state.status === 'accepted' && record.state.echoed) submissions.delete(id);
      }
      submissions.set(submission.id, submission);
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, submissions });
      return { sessions: next };
    }),

  settleSubmission: (sessionId, id, state) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      const previous = data?.submissions.get(id);
      if (!data || !previous) return s;
      if (previous.state.status === 'disconnected') {
        if (state.status !== 'accepted') return s;
        state = { status: 'disconnected', receipt: state.receipt };
      } else if (state.status === 'accepted') {
        const messageId = state.receipt.messageId;
        state = { ...state, echoed: data.messages.some((message) => message.role === 'user' && message.protocolMessageId === messageId) };
      }
      const submissions = new Map(data.submissions);
      submissions.set(id, { ...previous, state });
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, submissions });
      return { sessions: next };
    }),

  observeSubmissionEcho: (sessionId, messageId) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      let submissions: Map<string, PromptSubmission> | undefined;
      for (const [id, record] of data.submissions) {
        if (record.state.status === 'accepted' && record.state.receipt.messageId === messageId && !record.state.echoed) {
          submissions ??= new Map(data.submissions);
          submissions.set(id, { ...record, state: { ...record.state, echoed: true } });
        }
      }
      if (!submissions) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, submissions });
      return { sessions: next };
    }),

  disconnectSubmissions: (sessionId, submissionIds) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      if (![...submissionIds].some((id) => data.submissions.has(id))) return s;
      const submissions = new Map(data.submissions);
      for (const [id, record] of submissions) {
        if (!submissionIds.has(id)) continue;
        if (record.state.status === 'pending' || record.state.status === 'accepted' && !record.state.echoed) {
          submissions.set(id, { ...record, state: { status: 'disconnected', ...(record.state.status === 'accepted' ? { receipt: record.state.receipt } : {}) } });
        }
      }
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, submissions, foregroundState: 'unconfirmed', foreground: { state: 'unconfirmed' }, isStreaming: false });
      return { sessions: next };
    }),

  dismissSubmission: (sessionId, id) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      const submission = data?.submissions.get(id);
      if (!data || !submission || submission.state.status === 'pending') return s;
      const submissions = new Map(data.submissions);
      submissions.delete(id);
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, submissions });
      return { sessions: next };
    }),

  setIsStreaming: (sessionId, v) => sessionStore.getState().setForegroundState(sessionId, v ? 'running' : 'idle'),

  setStopReason: (sessionId, r, messageId) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data || data.messages.length === 0) return s;
      const next = new Map(s.sessions);
      const messages = [...data.messages];
      const messageIndex = messageId
        ? messages.findIndex((message) => message.id === messageId)
        : messages.length - 1;
      if (messageIndex < 0) return s;
      messages[messageIndex] = { ...messages[messageIndex], stopReason: r };
      next.set(sessionId, { ...data, messages });
      return { sessions: next };
    }),

  upsertToolCall: (sessionId, tc) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      const toolCalls = new Map(data.pendingToolCalls);
      const existing = toolCalls.get(tc.toolCallId);
      const orphanPatch = data.orphanedToolCallUpdates.get(tc.toolCallId);
      let orphanedToolCallUpdates = data.orphanedToolCallUpdates;
      let mergedTc = existing ? { ...existing, ...tc, expanded: existing.expanded } : tc;
      if (orphanPatch) {
        orphanedToolCallUpdates = new Map(data.orphanedToolCallUpdates);
        orphanedToolCallUpdates.delete(tc.toolCallId);
        mergedTc = mergeToolCallState(mergedTc, orphanPatch);
      }
      toolCalls.set(tc.toolCallId, mergedTc);

      const messages = attachToolCallToMessages(
        data.messages,
        mergedTc,
        () => generateId('msg'),
        Date.now(),
      );
      next.set(sessionId, { ...data, pendingToolCalls: toolCalls, orphanedToolCallUpdates, messages });
      return { sessions: next };
    }),

  updateToolCall: (sessionId, id, update) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const existing = data.pendingToolCalls.get(id);
      if (!existing) {
        // Legacy compatibility for bridges without `acpBridge.selfContainedRounds`:
        // buffer out-of-order updates while earlier historical rounds are still
        // unloaded (or tail history is actively replaying). Clone immutably so
        // Zustand state snapshots remain referentially pure.
        if (data.isLoadingHistory || data.loadedFromRound > 0) {
          const prevOrphan = data.orphanedToolCallUpdates.get(id);
          const orphanedToolCallUpdates = new Map(data.orphanedToolCallUpdates);
          orphanedToolCallUpdates.set(
            id,
            prevOrphan ? mergeToolCallPatch(prevOrphan, update) : { ...update },
          );
          const next = new Map(s.sessions);
          next.set(sessionId, { ...data, orphanedToolCallUpdates });
          return { sessions: next };
        }
        return s;
      }
      const toolCalls = new Map(data.pendingToolCalls);
      const updated = mergeToolCallState(existing, update);
      toolCalls.set(id, updated);
      const messages = replaceToolCallInMessages(data.messages, id, updated);

      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, pendingToolCalls: toolCalls, messages });
      return { sessions: next };
    }),

  appendToolCallContent: (sessionId, id, block) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const existing = data.pendingToolCalls.get(id);
      if (!existing) return s;
      const updated = { ...existing, content: [...(existing.content ?? []), block], expanded: existing.expanded };
      const pendingToolCalls = new Map(data.pendingToolCalls);
      pendingToolCalls.set(id, updated);
      const messages = replaceToolCallInMessages(data.messages, id, updated);
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, pendingToolCalls, messages });
      return { sessions: next };
    }),

  addPermissionRequest: (sessionId, req) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...data,
        pendingPermissions: [...data.pendingPermissions, req],
      });
      return { sessions: next };
    }),

  removePermissionRequest: (sessionId, requestId) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...data,
        pendingPermissions: data.pendingPermissions.filter((r) => r.id !== requestId),
      });
      return { sessions: next };
    }),

  rejectAllPermissions: (sessionId) => {
    // Reject outside the reducer (Promise settlement is a side effect), then
    // clear the queue inside `set` so subscribers see the emptied array.
    rejectPendingPermissions(sessionStore.getState().sessions.get(sessionId)?.pendingPermissions);
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data || data.pendingPermissions.length === 0) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, pendingPermissions: [] });
      return { sessions: next };
    });
  },

  dismissPendingPermissionsLocally: (sessionId, toolCallId) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data || data.pendingPermissions.length === 0) return s;
      const remaining = toolCallId
        ? data.pendingPermissions.filter(
            (r) => r.toolCall?.toolCallId !== toolCallId && r.subject?.toolCallId !== toolCallId,
          )
        : [];
      if (remaining.length === data.pendingPermissions.length) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, pendingPermissions: remaining });
      return { sessions: next };
    }),

  setPlan: (sessionId, entries) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const messages = [
        ...data.messages,
        {
          id: generateId('plan'),
          role: 'agent' as const,
          parts: [{ type: 'plan' as const, plan: entries }],
          timestamp: Date.now(),
        },
      ];
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, plan: entries, messages });
      return { sessions: next };
    }),

  upsertPlan: (sessionId, planId, entries, markdown, path) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const planPart = { type: 'plan' as const, plan: entries, planId, markdown, path };
      const messages = upsertPlanInMessages(
        data.messages,
        planPart,
        () => generateId('plan'),
        Date.now(),
      );
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, plan: entries, messages });
      return { sessions: next };
    }),

  removePlan: (sessionId, planId) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const messages = removePlanFromMessages(data.messages, planId);
      const remainingPlans = messages.flatMap((message) => message.parts
        .filter((part): part is Extract<Message['parts'][number], { type: 'plan' }> => part.type === 'plan')
        .map((part) => part.plan));
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, messages, plan: remainingPlans.at(-1) ?? [] });
      return { sessions: next };
    }),

  setIsLoadingHistory: (sessionId, v) =>
    set((s) => {
      if (!v && !s.sessions.has(sessionId)) return s;
      const data = s.sessions.get(sessionId) ?? createSessionData();
      if (data.isLoadingHistory === v && s.sessions.has(sessionId)) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, isLoadingHistory: v });
      return { sessions: next };
    }),

  setIsSyncing: (sessionId, v) =>
    set((s) => {
      if (!v && !s.sessions.has(sessionId)) return s;
      const data = s.sessions.get(sessionId) ?? createSessionData();
      if (data.isSyncing === v && s.sessions.has(sessionId)) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, isSyncing: v });
      return { sessions: next };
    }),

  setSyncCursor: (sessionId, cursor) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      // Within the same (epoch, generation), syncCursor.seq is strictly monotonic:
      // never allow a settled sync/load reply to roll back live updates already applied.
      let effectiveCursor = cursor;
      if (
        data.syncCursor &&
        cursor &&
        data.syncCursor.epoch === cursor.epoch &&
        data.syncCursor.generation === cursor.generation &&
        cursor.seq < data.syncCursor.seq
      ) {
        effectiveCursor = { ...cursor, seq: data.syncCursor.seq };
      }
      if (
        data.syncCursor === effectiveCursor ||
        (data.syncCursor &&
          effectiveCursor &&
          data.syncCursor.epoch === effectiveCursor.epoch &&
          data.syncCursor.generation === effectiveCursor.generation &&
          data.syncCursor.seq === effectiveCursor.seq &&
          data.syncCursor.clientId === effectiveCursor.clientId)
      ) {
        return s;
      }
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, syncCursor: effectiveCursor });
      return { sessions: next };
    }),

  setWindowedHistoryMeta: (sessionId, meta) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const loadedFromRound = Math.max(0, Math.floor(meta.loadedFromRound));
      // Stamp explicit server round indices on untagged loaded tail messages so
      // subsequent prepends (including 0-message archived rounds) never shift
      // round numbering or create a parallel index map in the UI.
      const messages = stampUnindexedMessageRounds(data.messages, loadedFromRound);
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...data,
        messages,
        turnIndex: meta.turnIndex,
        loadedFromRound,
      });
      return { sessions: next };
    }),

  prependHistoricalMessages: (
    sessionId,
    messages,
    newLoadedFromRound,
    extraOrphanToolCallUpdates,
  ) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const targetFrom = Math.max(0, Math.floor(newLoadedFromRound));
      if (targetFrom >= data.loadedFromRound) return s;

      const existingMessages = stampUnindexedMessageRounds(data.messages, data.loadedFromRound);
      const existingIds = new Set(existingMessages.map((m) => m.id));
      let uniqueNew = messages.filter((m) => !existingIds.has(m.id));
      let orphanedToolCallUpdates = data.orphanedToolCallUpdates;
      if (uniqueNew.length > 0 && data.orphanedToolCallUpdates.size > 0) {
        const remaining = new Map(data.orphanedToolCallUpdates);
        const patched = applyToolCallPatchesToMessages(uniqueNew, remaining);
        if (patched !== uniqueNew || remaining.size !== data.orphanedToolCallUpdates.size) {
          uniqueNew = patched;
          orphanedToolCallUpdates = remaining;
        }
      }
      let pendingToolCalls = data.pendingToolCalls;
      for (const msg of uniqueNew) {
        for (const part of msg.parts) {
          if (part.type === 'tool_calls') {
            for (const tc of part.toolCalls) {
              if (!pendingToolCalls.has(tc.toolCallId)) {
                if (pendingToolCalls === data.pendingToolCalls) {
                  pendingToolCalls = new Map(data.pendingToolCalls);
                }
                pendingToolCalls.set(tc.toolCallId, tc);
              }
            }
          }
        }
      }
      if (targetFrom === 0) {
        if (orphanedToolCallUpdates.size > 0) {
          orphanedToolCallUpdates = new Map();
        }
      } else if (extraOrphanToolCallUpdates && extraOrphanToolCallUpdates.size > 0) {
        let nextOrphans = orphanedToolCallUpdates;
        for (const [id, olderPatch] of extraOrphanToolCallUpdates) {
          if (pendingToolCalls.has(id)) continue;
          if (nextOrphans === data.orphanedToolCallUpdates) {
            nextOrphans = new Map(data.orphanedToolCallUpdates);
          }
          const newerPatch = nextOrphans.get(id);
          nextOrphans.set(
            id,
            newerPatch ? mergeToolCallPatch(olderPatch, newerPatch) : { ...olderPatch },
          );
        }
        orphanedToolCallUpdates = nextOrphans;
      }

      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...data,
        messages: uniqueNew.length > 0 ? [...uniqueNew, ...existingMessages] : existingMessages,
        pendingToolCalls,
        orphanedToolCallUpdates,
        loadedFromRound: targetFrom,
      });
      return { sessions: next };
    }),

  hydrateSessionSnapshot: (sessionId, snapshot) => {
    let hydrated = false;
    set((s) => {
      const existing = s.sessions.get(sessionId);
      // Never overwrite a session that already has live/loaded messages or is actively loading.
      if (existing && (existing.messages.length > 0 || existing.isLoadingHistory || existing.isSyncing)) {
        return s;
      }
      const base = existing ?? createSessionData();
      const pendingToolCalls = new Map<string, ToolCallState>();
      if (Array.isArray(snapshot.pendingToolCalls)) {
        for (const [id, tc] of snapshot.pendingToolCalls) {
          if (id && tc) pendingToolCalls.set(id, tc);
        }
      } else {
        for (const msg of snapshot.messages) {
          for (const part of msg.parts) {
            if (part.type === 'tool_calls') {
              for (const tc of part.toolCalls) {
                pendingToolCalls.set(tc.toolCallId, tc);
              }
            }
          }
        }
      }
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...base,
        messages: snapshot.messages,
        pendingToolCalls,
        plan: snapshot.plan ?? base.plan,
        usage: snapshot.usage !== undefined ? snapshot.usage : base.usage,
        configOptions:
          snapshot.configOptions && snapshot.configOptions.length > 0
            ? snapshot.configOptions
            : base.configOptions,
        availableCommands:
          snapshot.availableCommands && snapshot.availableCommands.length > 0
            ? snapshot.availableCommands
            : base.availableCommands,
        syncCursor: snapshot.syncCursor,
      });
      hydrated = true;
      return { sessions: next };
    });
    return hydrated;
  },

  setUsage: (sessionId, usage) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, usage });
      return { sessions: next };
    }),

  setConfigOptions: (sessionId, configOptions) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, configOptions });
      return { sessions: next };
    }),

  setAvailableCommands: (sessionId, commands) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, availableCommands: commands });
      return { sessions: next };
    }),

  setPartExpanded: (sessionId, messageId, partIndex, expanded) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const messages = data.messages.map((m) => {
        if (m.id !== messageId) return m;
        const part = m.parts[partIndex];
        if (!part || part.type !== 'thought') return m;
        const updatedPart = { ...part, expanded };
        const parts = [...m.parts];
        parts[partIndex] = updatedPart;
        return { ...m, parts };
      });
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, messages });
      return { sessions: next };
    }),

  setToolCallExpanded: (sessionId, toolCallId, expanded) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;

      // Update in pendingToolCalls
      const existing = data.pendingToolCalls.get(toolCallId);
      const pendingToolCalls = new Map(data.pendingToolCalls);
      if (existing) {
        pendingToolCalls.set(toolCallId, { ...existing, expanded });
      }

      // Update in messages (tool calls are embedded in tool_calls parts)
      const messages = data.messages.map((m) => {
        const tcPartIdx = m.parts.findIndex(
          (p) => p.type === 'tool_calls' && p.toolCalls.some((t) => t.toolCallId === toolCallId),
        );
        if (tcPartIdx < 0) return m;
        const part = m.parts[tcPartIdx];
        if (part.type !== 'tool_calls') return m;
        const updatedParts = [...m.parts];
        updatedParts[tcPartIdx] = {
          ...part,
          toolCalls: part.toolCalls.map((t) =>
            t.toolCallId === toolCallId ? { ...t, expanded } : t,
          ),
        };
        return { ...m, parts: updatedParts };
      });

      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, pendingToolCalls, messages });
      return { sessions: next };
    }),

  enqueueMessage: (sessionId, msg) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, queuedMessages: [...data.queuedMessages, msg] });
      return { sessions: next };
    }),

  dequeueMessage: (sessionId, queuedId) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const remaining = data.queuedMessages.filter((m) => m.id !== queuedId);
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...data,
        queuedMessages: remaining,
        queuePaused: remaining.length === 0 ? false : data.queuePaused,
      });
      return { sessions: next };
    }),

  dequeueMessagesFrom: (sessionId, queuedId): QueuedMessage[] => {
    const data: SessionData | undefined = sessionStore.getState().sessions.get(sessionId);
    if (!data || data.queuedMessages.length === 0) return [];
    const idx = data.queuedMessages.findIndex((m) => m.id === queuedId);
    if (idx < 0) return [];
    const removed = data.queuedMessages.slice(idx);
    set((s) => {
      const current = s.sessions.get(sessionId);
      if (!current) return s;
      const curIdx = current.queuedMessages.findIndex((m) => m.id === queuedId);
      if (curIdx < 0) return s;
      const nextRemaining = current.queuedMessages.slice(0, curIdx);
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...current,
        queuedMessages: nextRemaining,
        queuePaused: nextRemaining.length === 0 ? false : current.queuePaused,
      });
      return { sessions: next };
    });
    return removed;
  },

  shiftQueuedMessage: (sessionId): QueuedMessage | undefined => {
    const data: SessionData | undefined = sessionStore.getState().sessions.get(sessionId);
    if (!data || data.queuedMessages.length === 0) return undefined;
    const head: QueuedMessage = data.queuedMessages[0];
    set((s) => {
      const current = s.sessions.get(sessionId);
      if (!current) return s;
      const remaining = current.queuedMessages.slice(1);
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...current,
        queuedMessages: remaining,
        queuePaused: remaining.length === 0 ? false : current.queuePaused,
      });
      return { sessions: next };
    });
    return head;
  },

  drainQueuedMessages: (sessionId): QueuedMessage[] => {
    const data: SessionData | undefined = sessionStore.getState().sessions.get(sessionId);
    if (!data || data.queuedMessages.length === 0) return [];
    const drained = [...data.queuedMessages];
    set((s) => {
      const current = s.sessions.get(sessionId);
      if (!current || current.queuedMessages.length === 0) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...current, queuedMessages: [], queuePaused: false });
      return { sessions: next };
    });
    return drained;
  },

  setQueuePaused: (sessionId, paused) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data || data.queuePaused === paused) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, queuePaused: paused });
      return { sessions: next };
    }),

  addPendingSteer: (sessionId, msg) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, pendingSteers: [...data.pendingSteers, msg] });
      return { sessions: next };
    }),

  removePendingSteer: (sessionId, steerId) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const remaining = data.pendingSteers.filter((m) => m.id !== steerId);
      if (remaining.length === data.pendingSteers.length) return s;
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, pendingSteers: remaining });
      return { sessions: next };
    }),

  commitPendingSteers: (sessionId, onlySteerId): PendingSteerMessage[] => {
    const data: SessionData | undefined = sessionStore.getState().sessions.get(sessionId);
    if (!data || data.pendingSteers.length === 0) return [];
    const targetSteers = onlySteerId
      ? data.pendingSteers.filter((st) => st.id === onlySteerId)
      : [...data.pendingSteers];
    if (targetSteers.length === 0) return [];
    set((s) => {
      const current = s.sessions.get(sessionId);
      if (!current || current.pendingSteers.length === 0) return s;
      const toCommit = onlySteerId
        ? current.pendingSteers.filter((st) => st.id === onlySteerId)
        : current.pendingSteers;
      if (toCommit.length === 0) return s;
      const remaining = onlySteerId
        ? current.pendingSteers.filter((st) => st.id !== onlySteerId)
        : [];
      const userMsgs: Message[] = toCommit.map((st) => ({
        id: st.id,
        role: 'user',
        parts: [{ type: 'content', content: st.content }],
        timestamp: st.sentAt,
      }));
      const next = new Map(s.sessions);
      next.set(sessionId, {
        ...current,
        messages: [...current.messages, ...userMsgs],
        pendingSteers: remaining,
      });
      return { sessions: next };
    });
    return targetSteers;
  },

  updateTerminal: (sessionId, update) =>
    set((s) => {
      const data = s.sessions.get(sessionId);
      if (!data) return s;
      const terminals = new Map(data.terminals);
      const previous = terminals.get(update.terminalId);
      const hasSnapshot = Object.prototype.hasOwnProperty.call(update, 'outputBase64');
      terminals.set(update.terminalId, {
        ...previous,
        ...update,
        outputChunks: hasSnapshot ? [] : previous?.outputChunks ?? [],
        outputBytes: hasSnapshot ? decodeBase64(update.outputBase64) : previous?.outputBytes,
        outputMeta: hasSnapshot ? update.outputMeta : previous?.outputMeta,
      });
      const next = new Map(s.sessions);
      next.set(sessionId, { ...data, terminals });
      return { sessions: next };
    }),

  appendTerminalOutput: (sessionId, terminalId, data) =>
    set((s) => {
      const session = s.sessions.get(sessionId);
      if (!session) return s;
      const terminals = new Map(session.terminals);
      const previous = terminals.get(terminalId) ?? { terminalId, outputChunks: [] };
      terminals.set(terminalId, {
        ...previous,
        outputChunks: [...(previous.outputChunks ?? []), data],
        outputBytes: concatBytes(previous.outputBytes, decodeBase64(data)),
      });
      const next = new Map(s.sessions);
      next.set(sessionId, { ...session, terminals });
      return { sessions: next };
    }),
}));
