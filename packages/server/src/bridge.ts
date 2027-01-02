import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { createInterface, type Interface } from 'node:readline';
import { SOCKET_OPEN, type BridgeSocket } from './socketTypes.js';
import { buildAgySubprocessEnv, findInstalledAgyBinary, getAgyBrainDir } from './agyWebConfig.js';
import {
  inspectSessionsActivity,
  type SessionActivitySummary,
  type TrackedAcpTask,
} from './sessionInspector.js';
import {
  collectOptionSpec,
  deleteSavedSessionConfig,
  extractPersistedConfigFromOptions,
  getSavedSessionConfig,
  inferSessionConfigFromTranscriptTail,
  saveSessionConfig,
  type SessionConfigValue,
} from './sessionConfigStore.js';

export interface BridgeOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  proxy?: string;
  noProxy?: string;
}

interface PendingClientRequest {
  ws: BridgeSocket;
  origId: string | number;
  method?: string;
  sessionId?: string;
}

interface PendingInternalRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

interface PendingAgentRequest {
  idKey: string;
  sessionId?: string;
  toolCallId?: string;
  method: string;
  line: string;
  sentTo: BridgeSocket | null;
  deliveredTo: Set<BridgeSocket>;
}

interface CoalescableChunk {
  sessionId: string;
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk';
  messageId?: string;
  meta?: unknown;
  parts: string[];
  totalLength: number;
}

export interface CachedUpdateEntry {
  line: string | null;
  coalesce?: CoalescableChunk;
}

export interface TurnIndexEntry {
  index: number;
  userPreview: string;
  agentPreview: string;
  hasError?: boolean;
}

export interface IndexedRound {
  index: number;
  entries: CachedUpdateEntry[];
}

export interface PartitionedRounds {
  rounds: IndexedRound[];
  turnIndex: TurnIndexEntry[];
  tailMetaEntries: CachedUpdateEntry[];
}

interface DeltaLogEntry {
  seq: number;
  line: string;
  bytes: number;
  /** Client tab ID that originated a synthesized v1 user_message_chunk, skipped when syncing that same tab. */
  originClientId?: string;
}

interface LoadingWaiter {
  ws: BridgeSocket;
  origId: string | number;
  sameSocket?: boolean;
  /** When set, fulfill via `_acp/session/load_tail` (streaming only the last `tailRounds`). */
  tailRounds?: number;
}

interface SessionReplayCache {
  historyUpdates: CachedUpdateEntry[];
  liveUpdates: CachedUpdateEntry[];
  deltaLog: DeltaLogEntry[];
  deltaBytes: number;
  nextSeq: number;
  loadResult: Record<string, unknown> | null;
  hasFullHistory: boolean;
  loadGeneration: number;
  activePromptReqIds: Set<number>;
  loadingReqId: number | null;
  loadingWs: BridgeSocket | null;
  loadingWaiters: LoadingWaiter[];
  roundIndexCacheKey: string | null;
  roundIndexCache: PartitionedRounds | null;
  lastBroadcastConfigSig: string | null;
  lastTouchedAt: number;
}

const MAX_CACHED_UPDATES = 12_000;
const DEFAULT_TAIL_ROUNDS = 4;
const MAX_GET_ROUNDS_BATCH = 60;
const MAX_COALESCED_CHUNK_CHARS = 512 * 1024;
const MAX_IDLE_SESSION_CACHES = 60;
const MAX_DELTA_LOG_ENTRIES = 20_000;
const MAX_DELTA_LOG_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_IDLE_DELTA_BYTES = 128 * 1024 * 1024;
const TRANSCRIPT_SESSION_UPDATES = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'notice',
]);

function extractPermissionToolCallId(
  params: Record<string, unknown> | undefined,
): string | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const toolCall = params.toolCall as Record<string, unknown> | undefined;
  if (toolCall && typeof toolCall.toolCallId === 'string' && toolCall.toolCallId) {
    return toolCall.toolCallId;
  }
  const subject = params.subject as Record<string, unknown> | undefined;
  if (subject && typeof subject === 'object') {
    const subTc = subject.toolCall as Record<string, unknown> | undefined;
    if (subTc && typeof subTc.toolCallId === 'string' && subTc.toolCallId) {
      return subTc.toolCallId;
    }
    if (typeof subject.toolCallId === 'string' && subject.toolCallId) {
      return subject.toolCallId;
    }
  }
  return undefined;
}

function extractCoalescableChunk(
  msg: Record<string, unknown>,
  options?: { allowMeta?: boolean },
): CoalescableChunk | null {
  if (msg.method !== 'session/update') return null;
  for (const key of Object.keys(msg)) {
    if (key !== 'jsonrpc' && key !== 'method' && key !== 'params') return null;
  }
  const params = msg.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const allowMeta = options?.allowMeta === true;
  for (const key of Object.keys(params)) {
    if (
      key !== 'sessionId' &&
      key !== 'update' &&
      !(allowMeta && key === '_meta')
    ) {
      return null;
    }
  }
  if (allowMeta && params._meta !== undefined) {
    // Only coalesce chunks whose `_meta` contains solely the bridge-injected
    // `acpSync` cursor; preserve any agent-supplied `_meta` fields verbatim.
    if (
      !params._meta ||
      typeof params._meta !== 'object' ||
      Array.isArray(params._meta)
    ) {
      return null;
    }
    const metaKeys = Object.keys(params._meta as Record<string, unknown>);
    if (metaKeys.length !== 1 || metaKeys[0] !== 'acpSync') {
      return null;
    }
  }
  if (typeof params.sessionId !== 'string' || !params.sessionId) return null;

  const update = params.update as Record<string, unknown> | undefined;
  if (!update || typeof update !== 'object' || Array.isArray(update)) return null;
  const sessionUpdate = update.sessionUpdate;
  if (sessionUpdate !== 'agent_message_chunk' && sessionUpdate !== 'agent_thought_chunk') {
    return null;
  }
  for (const key of Object.keys(update)) {
    if (key !== 'sessionUpdate' && key !== 'content' && key !== 'messageId') return null;
  }
  if (update.messageId !== undefined && typeof update.messageId !== 'string') return null;

  const content = update.content as Record<string, unknown> | undefined;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  if (content.type !== 'text' || typeof content.text !== 'string') return null;
  for (const key of Object.keys(content)) {
    if (key !== 'type' && key !== 'text') return null;
  }

  return {
    sessionId: params.sessionId,
    sessionUpdate,
    ...(update.messageId !== undefined ? { messageId: update.messageId } : {}),
    ...(allowMeta && params._meta !== undefined ? { meta: params._meta } : {}),
    parts: [content.text],
    totalLength: content.text.length,
  };
}

const PREVIEW_MAX_CHARS = 120;

function formatPreviewSnippet(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > PREVIEW_MAX_CHARS
    ? `${collapsed.slice(0, PREVIEW_MAX_CHARS - 1)}…`
    : collapsed;
}

function serializeCoalescableChunk(c: CoalescableChunk): string {
  const text = c.parts.length === 1 ? c.parts[0] : c.parts.join('');
  c.parts = [text];
  c.totalLength = text.length;
  const update: Record<string, unknown> = {
    sessionUpdate: c.sessionUpdate,
    ...(c.messageId !== undefined ? { messageId: c.messageId } : {}),
    content: { type: 'text', text },
  };
  const params: Record<string, unknown> = {
    sessionId: c.sessionId,
    update,
    ...(c.meta !== undefined ? { _meta: c.meta } : {}),
  };
  return JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params });
}

function serializeCachedUpdateEntry(entry: CachedUpdateEntry): string {
  if (entry.line !== null) return entry.line;
  entry.line = serializeCoalescableChunk(entry.coalesce!);
  return entry.line;
}

function extractUpdatePayload(entry: CachedUpdateEntry): Record<string, unknown> | null {
  if (entry.coalesce) {
    const c = entry.coalesce;
    const text = c.parts.length === 1 ? c.parts[0] : c.parts.join('');
    c.parts = [text];
    c.totalLength = text.length;
    return {
      sessionUpdate: c.sessionUpdate,
      ...(c.messageId !== undefined ? { messageId: c.messageId } : {}),
      content: { type: 'text', text },
    };
  }
  if (!entry.line) return null;
  try {
    const parsed = JSON.parse(entry.line) as {
      params?: { update?: Record<string, unknown> };
    };
    const update = parsed?.params?.update;
    return update && typeof update === 'object' ? update : null;
  } catch {
    return null;
  }
}

/**
 * Partition buffered `session/update` entries into conversation rounds matching
 * the frontend's round boundary contract (`user_message_chunk` starts a new
 * round once agent activity has occurred, `messageId` changes, or a second
 * un-keyed user text block arrives). Non-transcript metadata updates are kept
 * separately (latest per update kind) so tail loads always include fresh
 * usage/config/command state.
 */
export function partitionCachedUpdatesIntoRounds(
  entries: readonly CachedUpdateEntry[],
): PartitionedRounds {
  interface MutableRound {
    index: number;
    entries: CachedUpdateEntry[];
    userMessageId?: string;
    userHasText: boolean;
    hasAgentActivity: boolean;
    userPreview: string;
    userFallbackPreview: string;
    agentPreview: string;
    agentFallbackPreview: string;
    hasError: boolean;
  }

  const rounds: MutableRound[] = [];
  const tailMetaByKind = new Map<string, CachedUpdateEntry>();
  const toolCallOwnerRound = new Map<string, MutableRound>();

  const startRound = (): MutableRound => {
    const next: MutableRound = {
      index: rounds.length,
      entries: [],
      userHasText: false,
      hasAgentActivity: false,
      userPreview: '',
      userFallbackPreview: '',
      agentPreview: '',
      agentFallbackPreview: '',
      hasError: false,
    };
    rounds.push(next);
    return next;
  };

  for (const entry of entries) {
    const current = rounds.length > 0 ? rounds[rounds.length - 1] : null;
    // Fast path for coalesced agent/thought text chunks: no JSON.parse needed.
    if (entry.coalesce) {
      const r = current ?? startRound();
      r.hasAgentActivity = true;
      r.entries.push(entry);
      if (entry.coalesce.sessionUpdate === 'agent_message_chunk' && !r.agentPreview) {
        let previewBuf = '';
        for (const part of entry.coalesce.parts) {
          previewBuf += part;
          if (previewBuf.trim().length >= PREVIEW_MAX_CHARS) break;
        }
        const snippet = formatPreviewSnippet(previewBuf);
        if (snippet) {
          r.agentPreview = snippet;
        }
      }
      continue;
    }

    const update = extractUpdatePayload(entry);
    const sessionUpdate =
      update && typeof update.sessionUpdate === 'string' ? update.sessionUpdate : undefined;
    if (!sessionUpdate) continue;

    if (!TRANSCRIPT_SESSION_UPDATES.has(sessionUpdate)) {
      if (
        current &&
        (sessionUpdate === 'state_update' || sessionUpdate === '_acp_prompt_finished') &&
        typeof update!.stopReason === 'string' &&
        update!.stopReason &&
        update!.stopReason !== 'end_turn'
      ) {
        current.hasError = true;
      }
      tailMetaByKind.set(sessionUpdate, entry);
      continue;
    }

    if (sessionUpdate === 'user_message_chunk') {
      const messageId =
        typeof update!.messageId === 'string' && update!.messageId
          ? update!.messageId
          : undefined;
      const content = update!.content as Record<string, unknown> | undefined;
      const isText = content?.type === 'text' && typeof content.text === 'string';
      const shouldStartNew =
        !current ||
        current.hasAgentActivity ||
        (current.entries.length > 0 && current.userMessageId !== messageId) ||
        (messageId === undefined && current.userHasText);

      const r = shouldStartNew ? startRound() : current;
      if (messageId !== undefined && r.userMessageId === undefined) {
        r.userMessageId = messageId;
      }
      if (isText) {
        r.userHasText = true;
        if (!r.userPreview) {
          r.userPreview = formatPreviewSnippet(content.text as string);
        }
      } else if (!r.userFallbackPreview && typeof content?.type === 'string') {
        r.userFallbackPreview =
          content.type === 'image'
            ? '[Image]'
            : content.type === 'resource_link' && typeof content.name === 'string'
              ? `[${content.name}]`
              : `[${content.type}]`;
      }
      r.entries.push(entry);
      continue;
    }

    const r = current ?? startRound();

    // Fold cross-round `tool_call` / `tool_call_update` mutations back onto the
    // round that created the tool call so every historical round returned by
    // `_acp/session/get_rounds` is self-contained and immutable once settled.
    let targetRound = r;
    if (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') {
      const toolCallId =
        typeof update!.toolCallId === 'string' && update!.toolCallId
          ? update!.toolCallId
          : undefined;
      if (toolCallId) {
        const owner = toolCallOwnerRound.get(toolCallId);
        if (owner) {
          targetRound = owner;
        } else if (sessionUpdate === 'tool_call') {
          toolCallOwnerRound.set(toolCallId, r);
        }
      }
    }
    if (targetRound === r) {
      r.hasAgentActivity = true;
    }
    targetRound.entries.push(entry);

    if (sessionUpdate === 'agent_message_chunk' && !r.agentPreview) {
      const content = update!.content as Record<string, unknown> | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        r.agentPreview = formatPreviewSnippet(content.text);
      }
    } else if (
      (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') &&
      targetRound === r
    ) {
      if (!r.agentFallbackPreview && typeof update!.title === 'string' && update!.title.trim()) {
        r.agentFallbackPreview = formatPreviewSnippet(update!.title);
      }
    } else if (sessionUpdate === 'notice') {
      if (!r.agentFallbackPreview && typeof update!.title === 'string' && update!.title.trim()) {
        r.agentFallbackPreview = formatPreviewSnippet(update!.title);
      }
    }
  }

  return {
    rounds: rounds.map((r) => ({ index: r.index, entries: r.entries })),
    turnIndex: rounds.map((r) => ({
      index: r.index,
      userPreview: r.userPreview || r.userFallbackPreview,
      agentPreview: r.agentPreview || r.agentFallbackPreview,
      ...(r.hasError ? { hasError: true } : {}),
    })),
    tailMetaEntries: Array.from(tailMetaByKind.values()),
  };
}

/**
 * Coalesce consecutive plain-text `agent_message_chunk` / `agent_thought_chunk`
 * delta lines (matching `sessionId`, `sessionUpdate`, `messageId`, and
 * `protocolVersion`) before sending `_acp/session/sync` over the wire,
 * preserving the last merged entry's `_meta.acpSync` sequence number.
 */
export function coalesceDeltaLinesForSync(lines: readonly string[]): string[] {
  const out: string[] = [];
  let pending: (CoalescableChunk & { singleRawLine: string | null }) | null = null;

  const flush = () => {
    if (!pending) return;
    out.push(
      pending.singleRawLine !== null
        ? pending.singleRawLine
        : serializeCoalescableChunk(pending),
    );
    pending = null;
  };

  for (const line of lines) {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      flush();
      out.push(line);
      continue;
    }

    const chunk = extractCoalescableChunk(parsed, { allowMeta: true });
    if (!chunk) {
      flush();
      out.push(line);
      continue;
    }

    const text = chunk.parts[0];
    if (
      pending &&
      pending.sessionId === chunk.sessionId &&
      pending.sessionUpdate === chunk.sessionUpdate &&
      pending.messageId === chunk.messageId &&
      pending.totalLength + text.length <= MAX_COALESCED_CHUNK_CHARS
    ) {
      pending.parts.push(text);
      pending.totalLength += text.length;
      pending.meta = chunk.meta;
      pending.singleRawLine = null;
    } else {
      flush();
      pending = {
        ...chunk,
        singleRawLine: line,
      };
    }
  }

  flush();
  return out;
}

interface TrackedToolCallMeta {
  name: string;
  commandLine?: string;
  summary?: string;
  isSchedule?: boolean;
  durationSeconds?: number;
}

function extractAcpToolOutputText(updateObj: Record<string, unknown>): string {
  const parts: string[] = [];
  const rawOutput = updateObj.rawOutput;
  if (typeof rawOutput === 'string') {
    parts.push(rawOutput);
  } else if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    const out = (rawOutput as Record<string, unknown>).output;
    if (typeof out === 'string') parts.push(out);
  }
  const content = updateObj.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const inner = rec.content as Record<string, unknown> | undefined;
      if (inner && typeof inner.text === 'string') {
        parts.push(inner.text);
      } else if (typeof rec.text === 'string') {
        parts.push(rec.text);
      }
    }
  }
  return parts.join('\n');
}

function normalizeShortTaskId(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.includes('/') ? trimmed.split('/').pop()! : trimmed;
}

/**
 * Persistent single-process ACP bridge with per-connection JSON-RPC request ID
 * remapping, multi-tab load isolation, active-prompt replay buffering, and
 * pending agent-request recovery across browser reconnects.
 */
export class PersistentAcpBridge {
  private readonly options: BridgeOptions;
  private proc: ChildProcess | null = null;
  private rl: Interface | null = null;
  private nextReqId = 1;
  private readonly clients = new Set<BridgeSocket>();
  private readonly pending = new Map<number, PendingClientRequest>();
  private readonly internalPending = new Map<number, PendingInternalRequest>();
  private readonly pendingAgentRequests = new Map<string, PendingAgentRequest>();
  private readonly sessionOwners = new Map<string, BridgeSocket>();
  private readonly loadedSessionSockets = new Map<string, Set<BridgeSocket>>();
  private readonly sessionCaches = new Map<string, SessionReplayCache>();
  private readonly activePromptByBridgeId = new Map<
    number,
    { sessionId: string; loadGeneration: number }
  >();
  private readonly loadingSessionByBridgeId = new Map<number, string>();
  private readonly socketClientId = new Map<BridgeSocket, string>();
  private readonly touchedSessionIds = new Set<string>();
  private readonly toolCallMetaBySession = new Map<string, Map<string, TrackedToolCallMeta>>();
  private readonly trackedTasksBySession = new Map<string, Map<string, TrackedAcpTask>>();
  private readonly dismissedSchedules = new Set<string>();
  private readonly dismissedSubagents = new Set<string>();
  private readonly subagentWatchers = new Map<string, FSWatcher>();
  private agentStartedAtMs: number | null = null;
  private activityTimer: ReturnType<typeof setInterval> | null = null;
  private activityDebounce: ReturnType<typeof setTimeout> | null = null;
  private activityBroadcastInFlight = false;
  private activityBroadcastPending = false;
  private readonly pendingForceSendSockets = new Set<BridgeSocket>();
  private lastActivityJson = '{}';
  private lastActivitySnapshot: Record<string, SessionActivitySummary> = {};
  private bridgeEpoch = randomUUID();
  private lastActiveWs: BridgeSocket | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(options: BridgeOptions) {
    this.options = options;
  }

  getAgentPid(): number | null {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc.pid ?? null;
    }
    return null;
  }

  isAgentInstalled(): boolean {
    return findInstalledAgyBinary(this.options.command) !== null;
  }

  /**
   * Reload the underlying `agy acp` process with updated binary path or proxy settings
   * (e.g. right after first-run download, Web OAuth sign-in, or proxy change).
   */
  reloadAgent(patch?: { command?: string; proxy?: string; noProxy?: string }): void {
    if (patch?.command?.trim()) this.options.command = patch.command.trim();
    if (patch && 'proxy' in patch) this.options.proxy = patch.proxy || undefined;
    if (patch && 'noProxy' in patch) this.options.noProxy = patch.noProxy || undefined;
    const oldProc = this.proc;
    this.resetProcessState('Reloading agy agent process', oldProc ?? undefined);
    if (oldProc && !oldProc.killed && oldProc.exitCode === null) {
      try {
        oldProc.stdin?.end();
        oldProc.kill();
      } catch {
        // Ignore already exited
      }
    }
    // `resetProcessState` closes connected sockets with 1012 so tabs reconnect
    // cleanly and run `initialize` against the fresh agent process.
  }

  getAgentStartedAtMs(): number | null {
    return this.getAgentPid() ? this.agentStartedAtMs : null;
  }

  getTouchedSessionIds(): string[] {
    return Array.from(this.touchedSessionIds);
  }

  dismissSchedule(sessionId: string, taskId: string): void {
    const shortId = normalizeShortTaskId(taskId);
    if (!sessionId || !shortId) return;
    this.dismissedSchedules.add(`${sessionId}:${shortId}`);
    this.removeTrackedTask(sessionId, shortId);
  }

  dismissSubagent(sessionId: string, subagentId: string): void {
    const clean = subagentId.trim();
    if (!sessionId || !clean) return;
    this.dismissedSubagents.add(`${sessionId}:${clean}`);
  }

  getDismissedSchedules(): string[] {
    return Array.from(this.dismissedSchedules);
  }

  getDismissedSubagents(): string[] {
    return Array.from(this.dismissedSubagents);
  }

  getTrackedTasks(): TrackedAcpTask[] {
    const now = Date.now();
    const out: TrackedAcpTask[] = [];
    for (const [sid, map] of this.trackedTasksBySession) {
      for (const [taskId, task] of map) {
        if (task.expiresAtMs !== undefined && now >= task.expiresAtMs) {
          map.delete(taskId);
          continue;
        }
        out.push(task);
      }
      if (map.size === 0) this.trackedTasksBySession.delete(sid);
    }
    return out;
  }

  removeTrackedTask(sessionId: string, taskId: string): void {
    const map = this.trackedTasksBySession.get(sessionId);
    if (!map) return;
    const shortId = normalizeShortTaskId(taskId);
    map.delete(shortId);
    map.delete(taskId);
    for (const [key, task] of map) {
      if (task.toolCallId && task.toolCallId === taskId) {
        map.delete(key);
      }
    }
    if (map.size === 0) this.trackedTasksBySession.delete(sessionId);
  }

  private ensureSubagentDirWatcher(sessionId: string): void {
    if (this.subagentWatchers.has(sessionId)) return;
    const brainRoot = getAgyBrainDir();
    const dir = join(brainRoot, sessionId, '.system_generated', 'subagents');
    if (!existsSync(dir)) return;
    try {
      const watcher = watch(dir, () => {
        this.scheduleActivityBroadcast();
      });
      watcher.on('error', () => {
        this.closeSubagentWatcher(sessionId);
      });
      this.subagentWatchers.set(sessionId, watcher);
    } catch {
      // Non-fatal: directory watcher optional
    }
  }

  private closeSubagentWatcher(sessionId: string): void {
    const w = this.subagentWatchers.get(sessionId);
    if (!w) return;
    this.subagentWatchers.delete(sessionId);
    try {
      w.close();
    } catch {
      // Ignore already closed
    }
  }

  private closeAllSubagentWatchers(): void {
    for (const sid of Array.from(this.subagentWatchers.keys())) {
      this.closeSubagentWatcher(sid);
    }
  }

  /**
   * Consume live ACP `tool_call` / `tool_call_update` payloads directly in memory
   * so background tasks, in-process schedules, and subagent spawns stay in sync
   * without polling `transcript.jsonl`.
   */
  observeToolCallUpdate(sessionId: string, updateObj: Record<string, unknown>): void {
    const toolCallId =
      typeof updateObj.toolCallId === 'string' && updateObj.toolCallId
        ? updateObj.toolCallId
        : undefined;
    const rawName = typeof updateObj.name === 'string' ? updateObj.name : undefined;
    const rawInput =
      (updateObj.rawInput && typeof updateObj.rawInput === 'object' && !Array.isArray(updateObj.rawInput)
        ? (updateObj.rawInput as Record<string, unknown>)
        : undefined) ??
      (updateObj.args && typeof updateObj.args === 'object' && !Array.isArray(updateObj.args)
        ? (updateObj.args as Record<string, unknown>)
        : undefined);

    let metaMap = this.toolCallMetaBySession.get(sessionId);
    if (toolCallId && rawName) {
      if (!metaMap) {
        metaMap = new Map();
        this.toolCallMetaBySession.set(sessionId, metaMap);
      }
      const commandLine =
        typeof rawInput?.CommandLine === 'string' ? rawInput.CommandLine : undefined;
      const toolSummary =
        typeof rawInput?.toolSummary === 'string' ? rawInput.toolSummary.trim() : undefined;
      const durationSeconds =
        typeof rawInput?.DurationSeconds === 'number' && Number.isFinite(rawInput.DurationSeconds)
          ? rawInput.DurationSeconds
          : undefined;
      const cronExpr =
        typeof rawInput?.CronExpression === 'string' ? rawInput.CronExpression.trim() : undefined;
      const promptText =
        typeof rawInput?.Prompt === 'string' ? rawInput.Prompt.trim() : undefined;
      const isSchedule = rawName === 'schedule';
      const summary = isSchedule
        ? durationSeconds !== undefined
          ? `Timer: ${promptText ? promptText.slice(0, 100) : `${durationSeconds}s`}`
          : `Cron: ${cronExpr ? `${cronExpr} ` : ''}${promptText ? promptText.slice(0, 90) : ''}`.trim()
        : toolSummary || (commandLine ? commandLine.slice(0, 120) : undefined);

      metaMap.set(toolCallId, {
        name: rawName,
        ...(commandLine ? { commandLine } : {}),
        ...(summary ? { summary } : {}),
        ...(isSchedule ? { isSchedule: true } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      });
      if (metaMap.size > 120) {
        const oldest = metaMap.keys().next().value;
        if (oldest !== undefined) metaMap.delete(oldest);
      }

      if (rawName === 'manage_task') {
        const action = typeof rawInput?.Action === 'string' ? rawInput.Action.toLowerCase() : '';
        const targetTaskId = typeof rawInput?.TaskId === 'string' ? rawInput.TaskId.trim() : '';
        if (action === 'kill' && targetTaskId) {
          this.removeTrackedTask(sessionId, targetTaskId);
        }
      } else if (rawName === 'invoke_subagent') {
        this.ensureSubagentDirWatcher(sessionId);
      }
    }

    const meta = toolCallId ? metaMap?.get(toolCallId) : undefined;
    if (meta?.name === 'invoke_subagent') {
      this.ensureSubagentDirWatcher(sessionId);
    }
    const outputText = extractAcpToolOutputText(updateObj);
    if (!outputText) return;

    const bgMatch = outputText.match(
      /Tool is running as a background task with task id:\s*([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?)/,
    );
    if (bgMatch) {
      const fullId = bgMatch[1].trim();
      if (!fullId.includes('/') || fullId.startsWith(`${sessionId}/`)) {
        const shortId = normalizeShortTaskId(fullId);
        const descMatch = outputText.match(/^Task Description:\s*([^\n]+)/m);
        const logMatch = outputText.match(/^Task logs are available at:\s*file:\/\/([^\s\n]+)/m);
        const rawDesc = descMatch?.[1]?.trim() ?? '';
        const isSchedule = Boolean(meta?.isSchedule || /^(?:Timer|Cron):/i.test(rawDesc));
        // On Linux, `/proc` `liveTasks` is authoritative for shell commands;
        // only track schedules cross-platform and non-schedule commands on win32.
        if (!isSchedule && process.platform !== 'win32') {
          return;
        }
        const now = Date.now();
        const expiresAtMs =
          isSchedule && meta?.durationSeconds !== undefined
            ? now + meta.durationSeconds * 1000 + 2000
            : undefined;
        let taskMap = this.trackedTasksBySession.get(sessionId);
        if (!taskMap) {
          taskMap = new Map();
          this.trackedTasksBySession.set(sessionId, taskMap);
        }
        taskMap.set(shortId, {
          sessionId,
          taskId: shortId,
          ...(toolCallId ? { toolCallId } : {}),
          summary: meta?.summary || (rawDesc ? rawDesc.slice(0, 120) : '') || shortId,
          ...(!isSchedule && (meta?.commandLine || rawDesc)
            ? { commandLine: meta?.commandLine || rawDesc }
            : {}),
          ...(logMatch?.[1] ? { logPath: logMatch[1] } : {}),
          ...(isSchedule ? { isSchedule: true } : {}),
          createdAtMs: now,
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        });
      }
      return;
    }

    const terminalMatch =
      outputText.match(/^Task\s+"([A-Za-z0-9_/-]+)"\s+cancel+ed/im) ??
      outputText.match(/^Task\s+"([A-Za-z0-9_/-]+)"\s+is not running/im);
    if (terminalMatch) {
      this.removeTrackedTask(sessionId, terminalMatch[1]);
    }
  }

  async getLiveActivitySnapshot(
    aliveTrackedTaskKeys?: Set<string>,
  ): Promise<Record<string, SessionActivitySummary>> {
    return inspectSessionsActivity(
      [],
      new Set(this.getActivePromptSessionIds()),
      new Set(this.getPendingPermissionSessionIds()),
      {
        agentPid: this.getAgentPid(),
        agentStartedAtMs: this.getAgentStartedAtMs(),
        trackedTasks: this.getTrackedTasks(),
        touchedSessionIds: this.touchedSessionIds,
        dismissedSchedules: this.dismissedSchedules,
        dismissedSubagents: this.dismissedSubagents,
        ...(aliveTrackedTaskKeys ? { aliveTrackedTaskKeys } : {}),
      },
    );
  }

  triggerActivityRefresh(immediate = false): void {
    this.scheduleActivityBroadcast(immediate);
  }

  private stopActivityTimers(): void {
    if (this.activityDebounce) {
      clearTimeout(this.activityDebounce);
      this.activityDebounce = null;
    }
    if (this.activityTimer) {
      clearInterval(this.activityTimer);
      this.activityTimer = null;
    }
  }

  private ensureActivityMonitor(): void {
    const hasTracked = this.getTrackedTasks().length > 0;
    const shouldMonitor =
      this.clients.size > 0 &&
      (this.activePromptByBridgeId.size > 0 ||
        this.pendingAgentRequests.size > 0 ||
        hasTracked ||
        Object.keys(this.lastActivitySnapshot).length > 0);
    if (!shouldMonitor) {
      if (this.activityTimer) {
        clearInterval(this.activityTimer);
        this.activityTimer = null;
      }
      this.closeAllSubagentWatchers();
      return;
    }
    for (const [sid, summary] of Object.entries(this.lastActivitySnapshot)) {
      if (summary.runningSubagents > 0) {
        this.ensureSubagentDirWatcher(sid);
      }
    }
    for (const sid of Array.from(this.subagentWatchers.keys())) {
      const act = this.lastActivitySnapshot[sid];
      if (!act || (act.runningSubagents === 0 && !act.activePrompt)) {
        this.closeSubagentWatcher(sid);
      }
    }
    if (!this.activityTimer) {
      this.activityTimer = setInterval(() => {
        void this.refreshAndBroadcastActivity(false);
      }, 2000);
      this.activityTimer.unref?.();
    }
  }

  private scheduleActivityBroadcast(immediate = false): void {
    if (this.clients.size === 0) return;
    if (immediate) {
      if (this.activityDebounce) {
        clearTimeout(this.activityDebounce);
        this.activityDebounce = null;
      }
      void this.refreshAndBroadcastActivity(false);
      return;
    }
    if (this.activityDebounce) return;
    this.activityDebounce = setTimeout(() => {
      this.activityDebounce = null;
      void this.refreshAndBroadcastActivity(false);
    }, 50);
    this.activityDebounce.unref?.();
  }

  private async refreshAndBroadcastActivity(forceSendTo?: BridgeSocket | false): Promise<void> {
    if (forceSendTo && forceSendTo.readyState === SOCKET_OPEN) {
      this.pendingForceSendSockets.add(forceSendTo);
    }
    if (this.activityBroadcastInFlight) {
      this.activityBroadcastPending = true;
      return;
    }
    this.activityBroadcastInFlight = true;
    const forceTargets = Array.from(this.pendingForceSendSockets);
    this.pendingForceSendSockets.clear();
    try {
      const aliveTrackedTaskKeys = new Set<string>();
      const snapshot = await this.getLiveActivitySnapshot(aliveTrackedTaskKeys);
      // Reconcile & evict finished tracked tasks per taskId so completed
      // Windows background jobs or expired/dismissed schedules never leak or
      // lock the 2s monitor on forever when sibling tasks remain active.
      const nowMs = Date.now();
      for (const [sid, taskMap] of this.trackedTasksBySession) {
        for (const [tid, task] of taskMap) {
          const taskKey = `${sid}:${tid}`;
          if (task.expiresAtMs !== undefined && task.expiresAtMs <= nowMs) {
            taskMap.delete(tid);
          } else if (task.isSchedule && this.dismissedSchedules.has(taskKey)) {
            taskMap.delete(tid);
          } else if (!task.isSchedule && !aliveTrackedTaskKeys.has(taskKey) && nowMs - task.createdAtMs >= 5000) {
            taskMap.delete(tid);
          }
        }
        if (taskMap.size === 0) {
          this.trackedTasksBySession.delete(sid);
        }
      }
      for (const sid of Array.from(this.touchedSessionIds)) {
        const act = snapshot[sid];
        const hasTracked = (this.trackedTasksBySession.get(sid)?.size ?? 0) > 0;
        if (
          !hasTracked &&
          (!act ||
            (act.runningTasks === 0 &&
              act.runningSubagents === 0 &&
              !act.activePrompt &&
              !act.pendingPermission))
        ) {
          this.touchedSessionIds.delete(sid);
          this.toolCallMetaBySession.delete(sid);
        }
      }
      const nextJson = JSON.stringify(snapshot);
      const changed = nextJson !== this.lastActivityJson;
      this.lastActivitySnapshot = snapshot;
      this.lastActivityJson = nextJson;
      const line = JSON.stringify({
        jsonrpc: '2.0',
        method: '_acp/activity_update',
        params: { active: snapshot },
      });
      if (changed) {
        for (const client of this.clients) {
          if (client.readyState === SOCKET_OPEN) {
            client.send(line);
          }
        }
      } else {
        for (const target of forceTargets) {
          if (this.clients.has(target) && target.readyState === SOCKET_OPEN) {
            target.send(line);
          }
        }
      }
      this.ensureActivityMonitor();
    } catch {
      // Non-fatal activity probe error
    } finally {
      this.activityBroadcastInFlight = false;
      if (this.activityBroadcastPending || this.pendingForceSendSockets.size > 0) {
        this.activityBroadcastPending = false;
        void this.refreshAndBroadcastActivity(false);
      }
    }
  }

  getActivePromptSessionIds(): string[] {
    const ids: string[] = [];
    for (const [sid, cache] of this.sessionCaches) {
      if (cache.activePromptReqIds.size > 0) ids.push(sid);
    }
    return ids;
  }

  getPendingPermissionSessionIds(): string[] {
    const ids = new Set<string>();
    for (const req of this.pendingAgentRequests.values()) {
      if (
        req.sessionId &&
        (req.method.includes('permission') || req.method.includes('elicitation'))
      ) {
        ids.add(req.sessionId);
      }
    }
    return Array.from(ids);
  }

  private getOrCreateCache(sessionId: string): SessionReplayCache {
    let cache = this.sessionCaches.get(sessionId);
    if (!cache) {
      this.evictIdleCachesIfNeeded();
      cache = {
        historyUpdates: [],
        liveUpdates: [],
        deltaLog: [],
        deltaBytes: 0,
        nextSeq: 0,
        loadResult: null,
        hasFullHistory: false,
        loadGeneration: 0,
        activePromptReqIds: new Set(),
        loadingReqId: null,
        loadingWs: null,
        loadingWaiters: [],
        roundIndexCacheKey: null,
        roundIndexCache: null,
        lastBroadcastConfigSig: null,
        lastTouchedAt: Date.now(),
      };
      this.sessionCaches.set(sessionId, cache);
    } else {
      cache.lastTouchedAt = Date.now();
    }
    return cache;
  }

  private evictIdleCachesIfNeeded(): void {
    let totalIdleDeltaBytes = 0;
    const idle: Array<[string, number, number]> = [];
    for (const [sid, cache] of this.sessionCaches) {
      if (cache.activePromptReqIds.size === 0 && cache.loadingReqId === null) {
        totalIdleDeltaBytes += cache.deltaBytes;
        idle.push([sid, cache.lastTouchedAt, cache.deltaBytes]);
      }
    }
    if (
      this.sessionCaches.size < MAX_IDLE_SESSION_CACHES &&
      totalIdleDeltaBytes <= MAX_TOTAL_IDLE_DELTA_BYTES
    ) {
      return;
    }
    idle.sort((a, b) => a[1] - b[1]);
    for (const [sid, , bytes] of idle) {
      if (
        this.sessionCaches.size < MAX_IDLE_SESSION_CACHES &&
        totalIdleDeltaBytes <= MAX_TOTAL_IDLE_DELTA_BYTES
      ) {
        break;
      }
      this.sessionCaches.delete(sid);
      totalIdleDeltaBytes = Math.max(0, totalIdleDeltaBytes - bytes);
    }
  }

  private stampSyncMetaOnMessage(
    msg: Record<string, unknown>,
    cache: SessionReplayCache,
    seq: number,
  ): string {
    const params =
      msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};
    const existingMeta =
      params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : {};
    return JSON.stringify({
      ...msg,
      params: {
        ...params,
        _meta: {
          ...existingMeta,
          acpSync: {
            epoch: this.bridgeEpoch,
            generation: cache.loadGeneration,
            seq,
          },
        },
      },
    });
  }

  private recordDeltaUpdate(
    cache: SessionReplayCache,
    msg: Record<string, unknown>,
    options?: { originClientId?: string },
  ): { seq: number; line: string } {
    const seq = ++cache.nextSeq;
    const line = this.stampSyncMetaOnMessage(msg, cache, seq);
    const bytes = Buffer.byteLength(line, 'utf8');
    cache.deltaLog.push({
      seq,
      line,
      bytes,
      ...(options?.originClientId ? { originClientId: options.originClientId } : {}),
    });
    cache.deltaBytes += bytes;

    while (
      cache.deltaLog.length > 1 &&
      (cache.deltaLog.length > MAX_DELTA_LOG_ENTRIES || cache.deltaBytes > MAX_DELTA_LOG_BYTES)
    ) {
      const dropped = cache.deltaLog.shift()!;
      cache.deltaBytes = Math.max(0, cache.deltaBytes - dropped.bytes);
    }
    return { seq, line };
  }

  private withSyncMeta(
    result: Record<string, unknown>,
    cache: SessionReplayCache,
    extraMeta?: Record<string, unknown>,
  ): Record<string, unknown> {
    const existingMeta =
      result._meta && typeof result._meta === 'object' && !Array.isArray(result._meta)
        ? (result._meta as Record<string, unknown>)
        : {};
    return {
      ...result,
      _meta: {
        ...existingMeta,
        ...(extraMeta ?? {}),
        acpSync: {
          epoch: this.bridgeEpoch,
          generation: cache.loadGeneration,
          seq: cache.nextSeq,
        },
      },
    };
  }

  private canCoalesce(prev: CoalescableChunk, next: CoalescableChunk): boolean {
    return (
      prev.sessionId === next.sessionId &&
      prev.sessionUpdate === next.sessionUpdate &&
      prev.messageId === next.messageId &&
      prev.totalLength + next.totalLength <= MAX_COALESCED_CHUNK_CHARS
    );
  }

  private pushCachedEntry(arr: CachedUpdateEntry[], entry: CachedUpdateEntry): void {
    if (entry.coalesce && arr.length > 0) {
      const prev = arr[arr.length - 1];
      if (prev.coalesce && this.canCoalesce(prev.coalesce, entry.coalesce)) {
        const chunkText =
          entry.coalesce.parts.length === 1
            ? entry.coalesce.parts[0]
            : entry.coalesce.parts.join('');
        prev.coalesce.parts.push(chunkText);
        prev.coalesce.totalLength += entry.coalesce.totalLength;
        prev.line = null;
        return;
      }
    }
    arr.push(entry);
    if (arr.length > MAX_CACHED_UPDATES) {
      arr.splice(0, arr.length - MAX_CACHED_UPDATES);
    }
  }

  private pushBounded(
    arr: CachedUpdateEntry[],
    line: string,
    parsedMsg?: Record<string, unknown>,
  ): void {
    const coalesce = parsedMsg ? extractCoalescableChunk(parsedMsg) : null;
    this.pushCachedEntry(arr, coalesce ? { line, coalesce } : { line });
  }

  private serializeCachedEntry(entry: CachedUpdateEntry): string {
    return serializeCachedUpdateEntry(entry);
  }

  private getPartitionedRounds(cache: SessionReplayCache): PartitionedRounds {
    const key = `${cache.loadGeneration}:${cache.historyUpdates.length}:${cache.liveUpdates.length}:${cache.nextSeq}`;
    if (cache.roundIndexCache && cache.roundIndexCacheKey === key) {
      return cache.roundIndexCache;
    }
    const allEntries =
      cache.liveUpdates.length === 0
        ? cache.historyUpdates
        : [...cache.historyUpdates, ...cache.liveUpdates];
    const partitioned = partitionCachedUpdatesIntoRounds(allEntries);
    cache.roundIndexCacheKey = key;
    cache.roundIndexCache = partitioned;
    return partitioned;
  }

  private replyTailFromCache(
    ws: BridgeSocket,
    origId: string | number,
    sessionId: string,
    cache: SessionReplayCache,
    requestedTailRounds: number,
  ): void {
    if (ws.readyState !== SOCKET_OPEN) return;
    const { rounds, turnIndex, tailMetaEntries } = this.getPartitionedRounds(cache);
    const totalRounds = rounds.length;
    const tailCount = Math.max(1, Math.min(requestedTailRounds, Math.max(1, totalRounds)));
    const loadedFromRound = Math.max(0, totalRounds - tailCount);

    for (let i = loadedFromRound; i < totalRounds; i++) {
      for (const entry of rounds[i].entries) {
        ws.send(this.serializeCachedEntry(entry));
      }
    }
    for (const metaEntry of tailMetaEntries) {
      ws.send(this.serializeCachedEntry(metaEntry));
    }

    this.markSessionLoaded(sessionId, ws);
    const loadRes = cache.loadResult ?? {};
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: origId,
        result: {
          ok: true,
          epoch: this.bridgeEpoch,
          generation: cache.loadGeneration,
          seq: cache.nextSeq,
          totalRounds,
          loadedFromRound,
          turnIndex,
          activePrompt: cache.activePromptReqIds.size > 0,
          ...(Array.isArray(loadRes.configOptions) ? { configOptions: loadRes.configOptions } : {}),
          ...(Array.isArray(loadRes.availableCommands)
            ? { availableCommands: loadRes.availableCommands }
            : {}),
        },
      }),
    );
    this.flushPendingAgentRequestsTo(ws, { onlySessionId: sessionId, allowSameSocket: true });
  }

  private replayCacheToClient(
    ws: BridgeSocket,
    origId: string | number,
    cache: SessionReplayCache,
    markActivePrompt: boolean,
  ): void {
    if (ws.readyState !== SOCKET_OPEN) return;
    for (const entry of cache.historyUpdates) {
      ws.send(this.serializeCachedEntry(entry));
    }
    for (const entry of cache.liveUpdates) {
      ws.send(this.serializeCachedEntry(entry));
    }
    const baseResult = cache.loadResult ?? {};
    ws.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: origId,
        result: this.withSyncMeta(
          baseResult,
          cache,
          markActivePrompt ? { acpActivePrompt: true } : undefined,
        ),
      }),
    );
  }

  private flushPendingAgentRequestsTo(
    ws: BridgeSocket,
    options?: { onlySessionId?: string; onlyGlobal?: boolean; allowSameSocket?: boolean },
  ): void {
    if (ws.readyState !== SOCKET_OPEN) return;
    for (const req of this.pendingAgentRequests.values()) {
      if (options?.onlyGlobal && req.sessionId) continue;
      if (options?.onlySessionId && req.sessionId !== options.onlySessionId) continue;
      if (!options?.allowSameSocket && req.deliveredTo.has(ws)) continue;
      const prevOpen = Boolean(req.sentTo && req.sentTo.readyState === SOCKET_OPEN);
      if (prevOpen) {
        if (req.sentTo === ws) {
          if (!options?.allowSameSocket) continue;
        } else {
          // Allow multi-tab permission/elicitation handoff when another tab loads the same session;
          // keep non-interactive requests pinned to their active executing socket.
          const allowPermissionHandoff = Boolean(
            options?.onlySessionId &&
              (req.method.includes('permission') || req.method.includes('elicitation')),
          );
          if (!allowPermissionHandoff) continue;
        }
      }
      req.sentTo = ws;
      req.deliveredTo.add(ws);
      ws.send(req.line);
    }
  }

  private prunePendingRequestsForSession(sessionId: string): void {
    for (const [idKey, req] of this.pendingAgentRequests) {
      if (req.sessionId === sessionId) {
        this.pendingAgentRequests.delete(idKey);
      }
    }
  }

  private markSessionLoaded(sessionId: string, ws: BridgeSocket): void {
    let set = this.loadedSessionSockets.get(sessionId);
    if (!set) {
      set = new Set();
      this.loadedSessionSockets.set(sessionId, set);
    }
    set.add(ws);
  }

  private findLoadedSocketForSession(sessionId: string, exclude?: BridgeSocket): BridgeSocket | null {
    const owner = this.sessionOwners.get(sessionId);
    if (owner && owner !== exclude && owner.readyState === SOCKET_OPEN) {
      const loaded = this.loadedSessionSockets.get(sessionId);
      if (loaded?.has(owner)) return owner;
    }
    const loaded = this.loadedSessionSockets.get(sessionId);
    if (!loaded) return null;
    for (const sock of loaded) {
      if (sock !== exclude && sock.readyState === SOCKET_OPEN) {
        return sock;
      }
    }
    return null;
  }

  private resetProcessState(reason: string, expectedProc?: ChildProcess): void {
    if (expectedProc && this.proc && this.proc !== expectedProc) return;
    const interruptedSessions: string[] = [];
    for (const [sid, cache] of this.sessionCaches) {
      if (cache.activePromptReqIds.size > 0) {
        interruptedSessions.push(sid);
      }
    }
    const promptOwnersBySession = new Map<string, Set<BridgeSocket>>();
    for (const entry of this.pending.values()) {
      if (entry.method === 'session/prompt' && entry.sessionId) {
        let owners = promptOwnersBySession.get(entry.sessionId);
        if (!owners) {
          owners = new Set();
          promptOwnersBySession.set(entry.sessionId, owners);
        }
        owners.add(entry.ws);
      }
    }
    this.initialized = false;
    this.initPromise = null;
    this.bridgeEpoch = randomUUID();
    this.failPending(reason);
    this.pendingAgentRequests.clear();
    this.loadedSessionSockets.clear();
    this.activePromptByBridgeId.clear();
    this.loadingSessionByBridgeId.clear();
    this.touchedSessionIds.clear();
    this.toolCallMetaBySession.clear();
    this.trackedTasksBySession.clear();
    this.dismissedSchedules.clear();
    this.dismissedSubagents.clear();
    this.closeAllSubagentWatchers();
    this.agentStartedAtMs = null;
    for (const cache of this.sessionCaches.values()) {
      cache.activePromptReqIds.clear();
      cache.liveUpdates = [];
      cache.deltaLog = [];
      cache.deltaBytes = 0;
      cache.nextSeq = 0;
      cache.hasFullHistory = false;
      cache.loadGeneration++;
      cache.loadingReqId = null;
      cache.loadingWs = null;
      cache.roundIndexCacheKey = null;
      cache.roundIndexCache = null;
      cache.lastBroadcastConfigSig = null;
      for (const waiter of cache.loadingWaiters) {
        if (waiter.ws.readyState === SOCKET_OPEN) {
          waiter.ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: waiter.origId,
              error: { code: -32000, message: reason },
            }),
          );
        }
      }
      cache.loadingWaiters = [];
    }
    for (const sid of interruptedSessions) {
      const promptOwners = promptOwnersBySession.get(sid);
      const finishedLine = JSON.stringify({
        jsonrpc: '2.0',
        method: '_acp/prompt_finished',
        params: {
          sessionId: sid,
          stopReason: 'error',
        },
      });
      for (const client of this.clients) {
        if (promptOwners?.has(client)) continue;
        if (client.readyState === SOCKET_OPEN) {
          client.send(finishedLine);
        }
      }
    }
    this.rl?.close();
    this.rl = null;
    if (!expectedProc || this.proc === expectedProc) {
      this.proc = null;
    }
    this.stopActivityTimers();
    this.pendingForceSendSockets.clear();
    this.lastActivitySnapshot = {};
    this.lastActivityJson = '{}';

    // Detach and close all attached sockets with 1012 (Service Restart) and an
    // RFC 6455 compliant reason (<= 123 UTF-8 bytes) so browsers reconnect
    // cleanly, re-run `initialize` against the fresh `agy acp`, receive the
    // new `bridgeEpoch`, and reload visible sessions without leaking old clients.
    const clientsToClose = Array.from(this.clients);
    this.clients.clear();
    this.socketClientId.clear();
    this.sessionOwners.clear();
    this.lastActiveWs = null;
    const closeReason = (() => {
      const buf = Buffer.from(reason, 'utf-8');
      if (buf.byteLength <= 123) return reason;
      let truncated = reason.slice(0, 120);
      while (Buffer.byteLength(truncated, 'utf-8') > 120 && truncated.length > 0) {
        truncated = truncated.slice(0, -1);
      }
      return `${truncated}...`;
    })();
    for (const client of clientsToClose) {
      if (client.readyState === SOCKET_OPEN) {
        try {
          client.close(1012, closeReason);
        } catch {
          // Ignore already-closing sockets
        }
      }
    }
  }

  attach(ws: BridgeSocket): void {
    this.clients.add(ws);
    this.lastActiveWs = ws;
    if (this.isAgentInstalled()) {
      this.ensureProcess();
    }

    ws.on('message', (raw) => {
      if (!this.clients.has(ws)) return;
      this.lastActiveWs = ws;
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf-8')
            : raw instanceof Uint8Array
              ? new TextDecoder().decode(raw)
              : raw instanceof ArrayBuffer
                ? new TextDecoder().decode(raw)
                : Buffer.concat(raw).toString('utf-8');

      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.handleClientMessage(ws, trimmed);
      }
    });

    const detach = () => {
      this.clients.delete(ws);
      this.socketClientId.delete(ws);
      if (this.lastActiveWs === ws) {
        this.lastActiveWs = this.clients.values().next().value ?? null;
      }
      for (const [id, entry] of this.pending) {
        if (entry.ws === ws) this.pending.delete(id);
      }
      for (const [sid, owner] of this.sessionOwners) {
        if (owner === ws) this.sessionOwners.delete(sid);
      }
      for (const [sid, sockets] of this.loadedSessionSockets) {
        sockets.delete(ws);
        if (sockets.size === 0) this.loadedSessionSockets.delete(sid);
      }
      for (const cache of this.sessionCaches.values()) {
        if (cache.loadingWs === ws) cache.loadingWs = null;
        if (cache.loadingWaiters.length > 0) {
          cache.loadingWaiters = cache.loadingWaiters.filter((w) => w.ws !== ws);
        }
      }
      // For global agent-initiated requests, hand off to any live fallback socket.
      // For session-scoped requests (e.g. permissions), ONLY hand off immediately to
      // another socket that has already loaded that exact session — never to an
      // unrelated tab viewing another session (which would hijack or auto-cancel it
      // on `session/load`). Otherwise leave `sentTo = null` so the next `session/load`
      // for that session flushes it cleanly after `resetSession`.
      const globalFallbackWs =
        (this.lastActiveWs && this.lastActiveWs.readyState === SOCKET_OPEN
          ? this.lastActiveWs
          : null) ?? Array.from(this.clients).find((c) => c.readyState === SOCKET_OPEN);
      for (const req of this.pendingAgentRequests.values()) {
        req.deliveredTo.delete(ws);
        if (req.sentTo === ws) {
          req.sentTo = null;
          const alreadyDelivered = Array.from(req.deliveredTo).find(
            (sock) => sock !== ws && sock.readyState === SOCKET_OPEN,
          );
          if (alreadyDelivered) {
            req.sentTo = alreadyDelivered;
          } else {
            const nextTarget = req.sessionId
              ? this.findLoadedSocketForSession(req.sessionId, ws)
              : globalFallbackWs;
            if (nextTarget) {
              req.sentTo = nextTarget;
              req.deliveredTo.add(nextTarget);
              nextTarget.send(req.line);
            }
          }
        }
      }
      if (this.clients.size === 0) {
        this.stopActivityTimers();
      }
    };

    ws.on('close', detach);
    ws.on('error', detach);
  }

  shutdown(): void {
    this.stopActivityTimers();
    this.rl?.close();
    this.rl = null;
    if (this.proc) {
      this.proc.stdin?.end();
      this.proc.kill(process.platform === 'win32' ? undefined : 'SIGTERM');
      this.proc = null;
    }
    this.initialized = false;
    this.initPromise = null;
    this.socketClientId.clear();
    this.bridgeEpoch = randomUUID();
    this.failPending('Bridge shutting down');
    this.pendingAgentRequests.clear();
    this.sessionOwners.clear();
    this.loadedSessionSockets.clear();
    this.sessionCaches.clear();
    this.activePromptByBridgeId.clear();
    this.loadingSessionByBridgeId.clear();
    this.touchedSessionIds.clear();
    this.toolCallMetaBySession.clear();
    this.trackedTasksBySession.clear();
    this.dismissedSchedules.clear();
    this.dismissedSubagents.clear();
    this.closeAllSubagentWatchers();
    this.agentStartedAtMs = null;
  }

  /**
   * Query `session/list` directly on the persistent ACP agent to enumerate
   * recorded sessions with their workspace `cwd`, title, and `updatedAt`.
   */
  async listSessions(): Promise<
    Array<{ sessionId: string; cwd?: string; title?: string; updatedAt?: string }>
  > {
    if (!this.isAgentInstalled()) return [];
    try {
      await this.ensureInitialized();
      const sessions: Array<{ sessionId: string; cwd?: string; title?: string; updatedAt?: string }> = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;

      for (let page = 0; page < 20; page++) {
        const params: Record<string, unknown> = {};
        if (cursor !== undefined) params.cursor = cursor;
        const msg = await this.requestInternal('session/list', params);
        const result = msg.result as
          | {
              sessions?: Array<{
                sessionId?: string;
                cwd?: string;
                title?: string;
                updatedAt?: string;
              }>;
              nextCursor?: string | null;
            }
          | undefined;
        for (const sess of result?.sessions ?? []) {
          const sid = typeof sess.sessionId === 'string' ? sess.sessionId.trim() : '';
          if (!sid || seenIds.has(sid)) continue;
          seenIds.add(sid);
          const rawCwd = typeof sess.cwd === 'string' ? sess.cwd.trim() : '';
          const cleanedCwd = rawCwd === '/' ? '/' : rawCwd.replace(/[/\\]+$/, '');
          sessions.push({
            sessionId: sid,
            ...(cleanedCwd ? { cwd: cleanedCwd } : {}),
            ...(typeof sess.title === 'string' && sess.title.trim()
              ? { title: sess.title.trim() }
              : {}),
            ...(typeof sess.updatedAt === 'string' && sess.updatedAt.trim()
              ? { updatedAt: sess.updatedAt.trim() }
              : {}),
          });
        }
        const nextCursor = result?.nextCursor;
        if (typeof nextCursor !== 'string' || nextCursor === '' || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      return sessions;
    } catch (err) {
      console.warn('[acp-server] failed to list sessions:', err);
      return [];
    }
  }

  /**
   * Query `session/list` directly on the persistent ACP agent to discover all
   * distinct workspace directories that have recorded sessions.
   */
  async discoverSessionCwds(): Promise<string[]> {
    const sessions = await this.listSessions();
    const cwds: string[] = [];
    const seen = new Set<string>();
    for (const sess of sessions) {
      if (sess.cwd && !seen.has(sess.cwd)) {
        seen.add(sess.cwd);
        cwds.push(sess.cwd);
      }
    }
    return cwds;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.requestInternal('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      })
        .then(() => {
          this.initialized = true;
        })
        .finally(() => {
          this.initPromise = null;
        });
    }
    await this.initPromise;
  }

  private requestInternal(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 8000,
  ): Promise<Record<string, unknown>> {
    const proc = this.ensureProcess();
    if (!proc.stdin || proc.stdin.destroyed) {
      return Promise.reject(new Error('Agent stdin is not writable'));
    }

    const bridgeId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.internalPending.delete(bridgeId);
        reject(new Error(`Internal ACP request "${method}" timed out`));
      }, timeoutMs);

      this.internalPending.set(bridgeId, { resolve, reject, timer, method });
      proc.stdin!.write(
        JSON.stringify({ jsonrpc: '2.0', id: bridgeId, method, params }) + '\n',
      );
    });
  }

  private ensureProcess(): ChildProcess {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const resolvedCommand = findInstalledAgyBinary(this.options.command) ?? this.options.command;
    const proc = spawn(resolvedCommand, this.options.args ?? [], {
      cwd: this.options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...buildAgySubprocessEnv({ proxy: this.options.proxy, noProxy: this.options.noProxy }),
        ...this.options.env,
      },
    });
    this.proc = proc;
    this.agentStartedAtMs = Date.now();
    proc.stdin?.on('error', () => {
      // Ignore EPIPE when agent exits concurrently with a write
    });

    const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity });
    this.rl = rl;

    rl.on('line', (line: string) => {
      this.handleAgentLine(line);
    });

    proc.stderr?.on('data', (data: Buffer) => {
      process.stderr.write(`[agent stderr] ${data.toString()}`);
    });

    proc.on('error', (err) => {
      console.error(`[acp-server] failed to spawn agent: ${err.message}`);
      this.resetProcessState(`Failed to start agent: ${err.message}`, proc);
    });

    proc.on('exit', (code, signal) => {
      console.warn(`[acp-server] agent exited (code=${code}, signal=${signal})`);
      this.resetProcessState(`Agent exited (${signal ?? code ?? 'unknown'})`, proc);
    });

    return proc;
  }

  private failPending(message: string): void {
    for (const [, entry] of this.pending) {
      if (entry.ws.readyState === SOCKET_OPEN) {
        entry.ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: entry.origId,
            error: { code: -32000, message },
          }),
        );
      }
    }
    this.pending.clear();

    for (const [, entry] of this.internalPending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    this.internalPending.clear();
  }

  private handleClientMessage(ws: BridgeSocket, rawLine: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }

    const params = msg.params as Record<string, unknown> | undefined;
    const sid = params && typeof params.sessionId === 'string' ? params.sessionId : undefined;
    if (sid) {
      this.sessionOwners.set(sid, ws);
    }

    // Client response to an agent-initiated request (e.g. permission approval):
    // preserve pending request if one tab cancels while another open tab still holds it;
    // otherwise first-response-wins and notify peer tabs to dismiss their modal.
    if (typeof msg.method !== 'string' && msg.id !== undefined && msg.id !== null) {
      const idKey = String(msg.id);
      const req = this.pendingAgentRequests.get(idKey);
      if (!req) {
        return;
      }

      const otherOpenSockets = Array.from(req.deliveredTo).filter(
        (sock) => sock !== ws && sock.readyState === SOCKET_OPEN,
      );
      const resultObj =
        msg.result && typeof msg.result === 'object' && !Array.isArray(msg.result)
          ? (msg.result as Record<string, unknown>)
          : undefined;
      const outcomeObj =
        resultObj?.outcome &&
        typeof resultObj.outcome === 'object' &&
        !Array.isArray(resultObj.outcome)
          ? (resultObj.outcome as Record<string, unknown>)
          : undefined;
      const isCancelledOutcome = outcomeObj?.outcome === 'cancelled';

      if (isCancelledOutcome && otherOpenSockets.length > 0) {
        req.deliveredTo.delete(ws);
        if (req.sentTo === ws) {
          req.sentTo = otherOpenSockets[0];
        }
        return;
      }

      this.pendingAgentRequests.delete(idKey);
      this.scheduleActivityBroadcast();
      const proc = this.ensureProcess();
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write(JSON.stringify(msg) + '\n');
      }
      if (otherOpenSockets.length > 0 && req.sessionId && req.method.includes('permission')) {
        const resolvedLine = JSON.stringify({
          jsonrpc: '2.0',
          method: '_acp/permission_resolved',
          params: {
            sessionId: req.sessionId,
            ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
          },
        });
        for (const peer of otherOpenSockets) {
          if (peer.readyState === SOCKET_OPEN) {
            peer.send(resolvedLine);
          }
        }
      }
      return;
    }

    // Bridge-local client registration for deduping synthesized user_message_chunk
    // entries during incremental reconnect sync. Never forwarded to the agent.
    if (msg.method === '_acp/client/register') {
      const clientId = typeof params?.clientId === 'string' ? params.clientId.trim() : '';
      if (clientId) {
        this.socketClientId.set(ws, clientId);
      }
      return;
    }

    // Bridge-local incremental session sync: replay only missed sequenced updates
    // after `afterSeq` when `epoch` and `generation` match and the delta log covers
    // the gap. Falls back cleanly (`ok: false`) so the client runs full `session/load`.
    if (
      msg.method === '_acp/session/sync' &&
      msg.id !== undefined &&
      msg.id !== null
    ) {
      const replySync = (result: Record<string, unknown>) => {
        if (ws.readyState === SOCKET_OPEN) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
        }
      };
      const reqEpoch = typeof params?.epoch === 'string' ? params.epoch : '';
      const reqGeneration = typeof params?.generation === 'number' ? params.generation : -1;
      const reqAfterSeq = typeof params?.afterSeq === 'number' ? params.afterSeq : -1;
      const reqClientId =
        (typeof params?.clientId === 'string' && params.clientId.trim()) ||
        this.socketClientId.get(ws) ||
        undefined;

      if (!sid) {
        replySync({ ok: false, reason: 'missing_session' });
        return;
      }
      if (reqEpoch !== this.bridgeEpoch) {
        replySync({ ok: false, reason: 'epoch_mismatch', epoch: this.bridgeEpoch });
        return;
      }
      const cache = this.sessionCaches.get(sid);
      if (!cache || !cache.hasFullHistory || cache.loadingReqId !== null) {
        replySync({ ok: false, reason: 'not_cached' });
        return;
      }
      if (reqGeneration !== cache.loadGeneration) {
        replySync({ ok: false, reason: 'generation_mismatch' });
        return;
      }
      if (!Number.isInteger(reqAfterSeq) || reqAfterSeq < 0 || reqAfterSeq > cache.nextSeq) {
        replySync({ ok: false, reason: 'invalid_seq' });
        return;
      }
      if (reqAfterSeq < cache.nextSeq) {
        const minSeq = cache.deltaLog.length > 0 ? cache.deltaLog[0].seq : cache.nextSeq + 1;
        if (reqAfterSeq < minSeq - 1) {
          replySync({ ok: false, reason: 'gap' });
          return;
        }
      }

      cache.lastTouchedAt = Date.now();
      let replayedCount = 0;
      if (reqAfterSeq < cache.nextSeq && ws.readyState === SOCKET_OPEN) {
        const rawLines: string[] = [];
        for (const entry of cache.deltaLog) {
          if (entry.seq <= reqAfterSeq) continue;
          if (reqClientId && entry.originClientId === reqClientId) continue;
          rawLines.push(entry.line);
        }
        const coalesced = coalesceDeltaLinesForSync(rawLines);
        for (const line of coalesced) {
          ws.send(line);
          replayedCount++;
        }
      }
      this.markSessionLoaded(sid, ws);
      const loadRes = cache.loadResult;
      replySync({
        ok: true,
        epoch: this.bridgeEpoch,
        generation: cache.loadGeneration,
        seq: cache.nextSeq,
        replayedCount,
        activePrompt: cache.activePromptReqIds.size > 0,
        ...(Array.isArray(loadRes?.configOptions) ? { configOptions: loadRes.configOptions } : {}),
        ...(Array.isArray(loadRes?.availableCommands) ? { availableCommands: loadRes.availableCommands } : {}),
      });
      this.flushPendingAgentRequestsTo(ws, { onlySessionId: sid });
      return;
    }

    // Bridge-local tail-first session load: stream ONLY the last `tailRounds`
    // rounds + latest metadata over the browser BridgeSocket along with the full
    // lightweight `turnIndex` for all rounds. On a cold cache miss, loads full
    // history from the local agent over stdio without streaming the full body
    // to the browser, then replies with just the requested tail.
    if (
      msg.method === '_acp/session/load_tail' &&
      msg.id !== undefined &&
      msg.id !== null
    ) {
      const origId = msg.id as string | number;
      const rawTail = typeof params?.tailRounds === 'number' ? params.tailRounds : DEFAULT_TAIL_ROUNDS;
      const tailRounds = Number.isFinite(rawTail) && rawTail >= 1 ? Math.floor(rawTail) : DEFAULT_TAIL_ROUNDS;
      const cwd = typeof params?.cwd === 'string' ? params.cwd : '';

      if (!sid) {
        if (ws.readyState === SOCKET_OPEN) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: origId, result: { ok: false, reason: 'missing_session' } }));
        }
        return;
      }

      const existing = this.sessionCaches.get(sid);
      if (existing && existing.hasFullHistory && existing.loadResult !== null) {
        existing.lastTouchedAt = Date.now();
        this.replyTailFromCache(ws, origId, sid, existing, tailRounds);
        return;
      }

      if (existing && existing.loadingReqId !== null) {
        existing.loadingWaiters.push({ ws, origId, tailRounds });
        return;
      }

      const proc = this.ensureProcess();
      if (!proc.stdin || proc.stdin.destroyed) {
        if (ws.readyState === SOCKET_OPEN) {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: origId,
              error: { code: -32000, message: 'ACP agent process not available' },
            }),
          );
        }
        return;
      }

      const bridgeId = this.nextReqId++;
      const cache = this.getOrCreateCache(sid);
      cache.loadingReqId = bridgeId;
      cache.loadingWs = null; // Buffer full history locally without streaming to browser
      cache.historyUpdates = [];
      cache.liveUpdates = [];
      cache.deltaLog = [];
      cache.deltaBytes = 0;
      cache.nextSeq = 0;
      cache.hasFullHistory = false;
      cache.loadGeneration++;
      cache.roundIndexCacheKey = null;
      cache.roundIndexCache = null;
      cache.lastBroadcastConfigSig = null;
      cache.loadingWaiters.push({ ws, origId, tailRounds });
      this.loadingSessionByBridgeId.set(bridgeId, sid);

      proc.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: bridgeId,
          method: 'session/load',
          params: { sessionId: sid, cwd, mcpServers: [] },
        }) + '\n',
      );
      return;
    }

    // Bridge-local random-access round fetch: returns raw `session/update`
    // payloads for the requested round indices without interfering with the
    // live BridgeSocket stream.
    if (
      msg.method === '_acp/session/get_rounds' &&
      msg.id !== undefined &&
      msg.id !== null
    ) {
      const origId = msg.id as string | number;
      const replyRounds = (result: Record<string, unknown>) => {
        if (ws.readyState === SOCKET_OPEN) {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: origId, result }));
        }
      };
      if (!sid) {
        replyRounds({ ok: false, reason: 'missing_session' });
        return;
      }
      const cache = this.sessionCaches.get(sid);
      if (!cache || !cache.hasFullHistory || cache.loadingReqId !== null) {
        replyRounds({ ok: false, reason: 'not_cached' });
        return;
      }
      cache.lastTouchedAt = Date.now();
      const { rounds } = this.getPartitionedRounds(cache);
      const rawIndices = Array.isArray(params?.indices) ? params.indices : [];
      const seen = new Set<number>();
      const outRounds: Array<{ index: number; updates: Record<string, unknown>[] }> = [];
      for (const raw of rawIndices) {
        if (outRounds.length >= MAX_GET_ROUNDS_BATCH) break;
        if (typeof raw !== 'number' || !Number.isInteger(raw)) continue;
        if (raw < 0 || raw >= rounds.length || seen.has(raw)) continue;
        seen.add(raw);
        const updates: Record<string, unknown>[] = [];
        for (const entry of rounds[raw].entries) {
          const payload = extractUpdatePayload(entry);
          if (payload) updates.push(payload);
        }
        outRounds.push({ index: raw, updates });
      }
      replyRounds({
        ok: true,
        totalRounds: rounds.length,
        rounds: outRounds,
      });
      return;
    }

    // CRITICAL: If a browser refreshes or another tab connects while `session/prompt`
    // is in-flight on `agy acp`, forwarding `session/load` for the same session would
    // cause `agy acp` to cancel the active turn. Replay our buffered history + live
    // updates directly to the client so the running turn continues uninterrupted —
    // ONLY when we have full history and a valid loadResult in cache.
    if (
      msg.method === 'session/load' &&
      msg.id !== undefined &&
      msg.id !== null &&
      sid
    ) {
      const cache = this.sessionCaches.get(sid);
      if (
        cache &&
        cache.hasFullHistory &&
        cache.activePromptReqIds.size > 0 &&
        cache.loadResult !== null
      ) {
        this.replayCacheToClient(ws, msg.id as string | number, cache, true);
        this.markSessionLoaded(sid, ws);
        this.flushPendingAgentRequestsTo(ws, { onlySessionId: sid, allowSameSocket: true });
        return;
      }
      // Deduplicate concurrent `session/load` on the same session so a second tab
      // does not clobber the first load's history buffer. If the duplicate comes
      // from the exact same socket already streaming live history, mark it so we
      // only send the JSON-RPC result on completion without duplicating updates.
      if (cache && cache.loadingReqId !== null) {
        cache.loadingWaiters.push({
          ws,
          origId: msg.id as string | number,
          sameSocket: cache.loadingWs === ws,
        });
        return;
      }
    }

    const proc = this.ensureProcess();
    if (!proc.stdin || proc.stdin.destroyed) return;

    // Client -> agent request: remap JSON-RPC id to avoid collisions across reconnects/tabs.
    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      const bridgeId = this.nextReqId++;
      this.pending.set(bridgeId, {
        ws,
        origId: msg.id as string | number,
        method: msg.method,
        sessionId: sid,
      });

      if (msg.method === 'session/load' && sid) {
        const cache = this.getOrCreateCache(sid);
        cache.loadingReqId = bridgeId;
        cache.loadingWs = ws;
        cache.historyUpdates = [];
        cache.liveUpdates = [];
        cache.deltaLog = [];
        cache.deltaBytes = 0;
        cache.nextSeq = 0;
        cache.hasFullHistory = false;
        cache.loadGeneration++;
        cache.roundIndexCacheKey = null;
        cache.roundIndexCache = null;
        cache.lastBroadcastConfigSig = null;
        this.loadingSessionByBridgeId.set(bridgeId, sid);
      } else if (msg.method === 'session/prompt' && sid) {
        this.touchedSessionIds.add(sid);
        this.markSessionLoaded(sid, ws);
        const cache = this.getOrCreateCache(sid);
        const isSteerIntoActiveTurn = cache.activePromptReqIds.size > 0;
        cache.activePromptReqIds.add(bridgeId);
        if (!isSteerIntoActiveTurn) {
          cache.liveUpdates = [];
        }
        this.activePromptByBridgeId.set(bridgeId, {
          sessionId: sid,
          loadGeneration: cache.loadGeneration,
        });
        this.scheduleActivityBroadcast();
        // Synthesize user_message_chunk replay entries for ACP v1 prompts
        // so a mid-turn page reload still displays the user's message, and forward
        // them to other open tabs currently viewing this session (excluding any
        // socket currently loading/waiting on replay) to keep them in sync.
        const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
        const loadedSockets = this.loadedSessionSockets.get(sid);
        const loadingWaiterSockets = new Set(cache.loadingWaiters.map((w) => w.ws));
        const rawMeta =
          params && typeof params._meta === 'object' && params._meta !== null
            ? (params._meta as Record<string, unknown>)
            : null;
        const clientMsgId =
          rawMeta && typeof rawMeta.acpClientMessageId === 'string' && rawMeta.acpClientMessageId.trim()
            ? rawMeta.acpClientMessageId.trim()
            : null;
        // Strip bridge-private client message id before forwarding to the agent.
        if (params && rawMeta && 'acpClientMessageId' in rawMeta) {
          const cleanedMeta = { ...rawMeta };
          delete cleanedMeta.acpClientMessageId;
          if (Object.keys(cleanedMeta).length > 0) {
            params._meta = cleanedMeta;
          } else {
            delete params._meta;
          }
        }
        const synthMessageId = clientMsgId ?? `user-prompt-${bridgeId}`;
        const originClientId = this.socketClientId.get(ws);
        let recordedPromptBlocks = 0;
        for (const block of promptBlocks) {
          if (block && typeof block === 'object') {
            const chunkMsg: Record<string, unknown> = {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'user_message_chunk',
                  messageId: synthMessageId,
                  content: block,
                },
              },
            };
            const { line: chunkLine } = this.recordDeltaUpdate(cache, chunkMsg, { originClientId });
            recordedPromptBlocks++;
            this.pushBounded(cache.liveUpdates, chunkLine);
            if (loadedSockets) {
              for (const otherWs of loadedSockets) {
                if (
                  otherWs !== ws &&
                  otherWs !== cache.loadingWs &&
                  !loadingWaiterSockets.has(otherWs) &&
                  otherWs.readyState === SOCKET_OPEN
                ) {
                  otherWs.send(chunkLine);
                }
              }
            }
          }
        }
        // Advance the sending tab's syncCursor immediately past its own synthesized
        // user_message_chunk(s) so a subsequent reconnect does not replay them.
        if (recordedPromptBlocks > 0 && ws.readyState === SOCKET_OPEN) {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: '_acp_sync_cursor' },
                _meta: {
                  acpSync: {
                    epoch: this.bridgeEpoch,
                    generation: cache.loadGeneration,
                    seq: cache.nextSeq,
                  },
                },
              },
            }),
          );
        }
      } else if ((msg.method === 'session/close' || msg.method === 'session/delete') && sid) {
        const closingCache = this.sessionCaches.get(sid);
        if (closingCache) {
          closingCache.loadingReqId = null;
          closingCache.loadingWs = null;
          for (const waiter of closingCache.loadingWaiters) {
            if (waiter.ws.readyState === SOCKET_OPEN) {
              waiter.ws.send(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: waiter.origId,
                  error: { code: -32000, message: 'Session closed' },
                }),
              );
            }
          }
          closingCache.loadingWaiters = [];
        }
        this.sessionCaches.delete(sid);
        this.sessionOwners.delete(sid);
        this.loadedSessionSockets.delete(sid);
        this.touchedSessionIds.delete(sid);
        this.toolCallMetaBySession.delete(sid);
        this.trackedTasksBySession.delete(sid);
        this.closeSubagentWatcher(sid);
        this.prunePendingRequestsForSession(sid);
        if (msg.method === 'session/delete') {
          void deleteSavedSessionConfig(sid);
        }
        this.scheduleActivityBroadcast();
      }

      proc.stdin.write(JSON.stringify({ ...msg, id: bridgeId }) + '\n');
      return;
    }

    // Notification or client response to an agent-initiated request.
    proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  /**
   * Restore all persisted session-scoped `configOptions` (model, thought_level,
   * permission mode, boolean flags, etc.) on the underlying agent right after
   * `session/load` completes (falling back to the session's latest
   * `PLANNER_RESPONSE.model` in `transcript.jsonl` if never explicitly recorded
   * yet). Always scoped strictly to `sessionId`.
   */
  private async restorePersistedSessionConfig(
    sessionId: string,
    baseResult: Record<string, unknown>,
    expectedEpoch: string,
    cache: SessionReplayCache,
    bridgeId: number,
  ): Promise<Record<string, unknown>> {
    const isStillValid = () =>
      this.bridgeEpoch === expectedEpoch &&
      this.sessionCaches.get(sessionId) === cache &&
      cache.loadingReqId === bridgeId;

    let configOptions = Array.isArray(baseResult.configOptions)
      ? (baseResult.configOptions as unknown[])
      : null;
    if (!configOptions || configOptions.length === 0) return baseResult;

    let desiredOptions: Record<string, SessionConfigValue> | undefined = (
      await getSavedSessionConfig(sessionId)
    )?.options;
    if (!isStillValid()) return baseResult;
    if (!desiredOptions) {
      desiredOptions =
        (await inferSessionConfigFromTranscriptTail(sessionId, configOptions)) ?? undefined;
      if (!isStillValid()) return baseResult;
    }

    if (desiredOptions) {
      // Apply `model` first because changing model can change available sub-options
      // (such as `thought_level`); then apply every remaining persisted option.
      const keys = Object.keys(desiredOptions);
      keys.sort((a, b) => (a === 'model' ? -1 : b === 'model' ? 1 : 0));
      for (const configId of keys) {
        if (!isStillValid()) return baseResult;
        const targetVal = desiredOptions[configId];
        const spec = collectOptionSpec(configOptions, configId);
        if (!spec || spec.currentValue === targetVal) continue;
        if (spec.type === 'select') {
          if (typeof targetVal !== 'string' || !spec.values?.has(targetVal)) continue;
        } else if (typeof targetVal !== 'boolean') {
          continue;
        }
        try {
          const resp = await this.requestInternal(
            'session/set_config_option',
            { sessionId, configId, value: targetVal },
            10_000,
          );
          if (!isStillValid()) return baseResult;
          const respRes = resp.result as Record<string, unknown> | undefined;
          if (Array.isArray(respRes?.configOptions)) {
            configOptions = respRes.configOptions;
          }
        } catch (err) {
          console.warn(
            `[acp-agent] failed to restore ${configId}=${String(targetVal)} for session ${sessionId}:`,
            err,
          );
        }
      }
    }

    if (!isStillValid()) return baseResult;
    const effective = extractPersistedConfigFromOptions(configOptions);
    if (effective) {
      void saveSessionConfig(sessionId, effective);
    }

    return configOptions === baseResult.configOptions
      ? baseResult
      : { ...baseResult, configOptions };
  }

  /**
   * Broadcast authoritative `config_option_update` for `sessionId` to all open
   * frontends (stamping `_meta.acpSync` only on sockets that already loaded
   * `sessionId` so unloaded tabs update their store for `sessionId` without
   * perturbing sync cursors or affecting any other session).
   */
  private broadcastSessionConfigOptions(
    sessionId: string,
    cache: SessionReplayCache,
    configOptions: unknown[],
    options?: { excludeWs?: BridgeSocket; skipIfUnchanged?: boolean },
  ): void {
    const sig = JSON.stringify(configOptions);
    if (options?.skipIfUnchanged && cache.lastBroadcastConfigSig === sig) {
      return;
    }
    cache.lastBroadcastConfigSig = sig;
    const updateMsg: Record<string, unknown> = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions,
        },
      },
    };
    const rawLine = JSON.stringify(updateMsg);
    const { line: stampedLine } = this.recordDeltaUpdate(cache, updateMsg);
    if (cache.activePromptReqIds.size > 0) {
      this.pushBounded(cache.liveUpdates, stampedLine, updateMsg);
    } else {
      this.pushBounded(cache.historyUpdates, stampedLine, updateMsg);
    }
    const loadedSockets = this.loadedSessionSockets.get(sessionId);
    const loadingWaiterSockets = new Set(cache.loadingWaiters.map((w) => w.ws));
    for (const sock of this.clients) {
      if (sock === options?.excludeWs) continue;
      if (sock === cache.loadingWs || loadingWaiterSockets.has(sock)) continue;
      if (sock.readyState === SOCKET_OPEN) {
        sock.send(loadedSockets?.has(sock) ? stampedLine : rawLine);
      }
    }
  }

  private finalizeSessionLoad(
    bridgeId: number,
    loadedSid: string,
    cache: SessionReplayCache,
    primaryEntry: PendingClientRequest | undefined,
    rawMsg: Record<string, unknown>,
    finalResult: Record<string, unknown> | undefined,
    expectedEpoch: string,
  ): void {
    if (
      this.bridgeEpoch !== expectedEpoch ||
      this.sessionCaches.get(loadedSid) !== cache ||
      cache.loadingReqId !== bridgeId
    ) {
      if (primaryEntry && primaryEntry.ws.readyState === SOCKET_OPEN) {
        primaryEntry.ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: primaryEntry.origId,
            error: { code: -32000, message: 'Session closed' },
          }),
        );
      }
      return;
    }
    cache.loadingReqId = null;
    cache.loadingWs = null;
    if (!rawMsg.error && finalResult) {
      cache.loadResult = finalResult;
      cache.hasFullHistory = true;
    }
    const loadedWaiters = cache.loadingWaiters;
    cache.loadingWaiters = [];

    if (primaryEntry) {
      if (primaryEntry.ws.readyState === SOCKET_OPEN) {
        if (!rawMsg.error && finalResult) {
          primaryEntry.ws.send(
            JSON.stringify({
              ...rawMsg,
              id: primaryEntry.origId,
              result: this.withSyncMeta(finalResult, cache),
            }),
          );
        } else {
          primaryEntry.ws.send(JSON.stringify({ ...rawMsg, id: primaryEntry.origId }));
        }
      }
      if (!rawMsg.error && primaryEntry.ws.readyState === SOCKET_OPEN) {
        this.markSessionLoaded(loadedSid, primaryEntry.ws);
        this.flushPendingAgentRequestsTo(primaryEntry.ws, {
          onlySessionId: loadedSid,
          allowSameSocket: true,
        });
      }
    }

    for (const waiter of loadedWaiters) {
      if (rawMsg.error) {
        if (waiter.ws.readyState === SOCKET_OPEN) {
          waiter.ws.send(JSON.stringify({ jsonrpc: '2.0', id: waiter.origId, error: rawMsg.error }));
        }
      } else if (waiter.tailRounds !== undefined) {
        this.replyTailFromCache(waiter.ws, waiter.origId, loadedSid, cache, waiter.tailRounds);
      } else if (waiter.sameSocket) {
        if (waiter.ws.readyState === SOCKET_OPEN) {
          const baseResult = cache.loadResult ?? {};
          const markActivePrompt = cache.activePromptReqIds.size > 0;
          waiter.ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: waiter.origId,
              result: this.withSyncMeta(
                baseResult,
                cache,
                markActivePrompt ? { acpActivePrompt: true } : undefined,
              ),
            }),
          );
        }
      } else {
        this.replayCacheToClient(
          waiter.ws,
          waiter.origId,
          cache,
          cache.activePromptReqIds.size > 0,
        );
        if (waiter.ws.readyState === SOCKET_OPEN) {
          this.markSessionLoaded(loadedSid, waiter.ws);
          this.flushPendingAgentRequestsTo(waiter.ws, {
            onlySessionId: loadedSid,
            allowSameSocket: true,
          });
        }
      }
    }
  }

  private handleAgentLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to an internal or remapped client request.
    if (typeof msg.method !== 'string' && typeof msg.id === 'number') {
      const internal = this.internalPending.get(msg.id);
      if (internal) {
        this.internalPending.delete(msg.id);
        clearTimeout(internal.timer);
        if (internal.method === 'initialize' && !msg.error) {
          this.initialized = true;
        }
        if (msg.error) {
          const errMsg =
            typeof (msg.error as { message?: unknown }).message === 'string'
              ? (msg.error as { message: string }).message
              : `ACP error on ${internal.method}`;
          internal.reject(new Error(errMsg));
        } else {
          internal.resolve(msg);
        }
        return;
      }

      // Handle completion of in-flight session/load (including persisted per-session
      // model/thought_level restoration before replying to waiting clients).
      const loadedSid = this.loadingSessionByBridgeId.get(msg.id);
      if (loadedSid) {
        this.loadingSessionByBridgeId.delete(msg.id);
        const primaryEntry = this.pending.get(msg.id);
        if (primaryEntry) this.pending.delete(msg.id);
        const cache = this.sessionCaches.get(loadedSid);
        if (cache && cache.loadingReqId === msg.id) {
          const rawResult =
            !msg.error && msg.result && typeof msg.result === 'object'
              ? (msg.result as Record<string, unknown>)
              : undefined;
          const expectedEpoch = this.bridgeEpoch;
          if (rawResult && Array.isArray(rawResult.configOptions) && rawResult.configOptions.length > 0) {
            const bridgeId = msg.id;
            void this.restorePersistedSessionConfig(
              loadedSid,
              rawResult,
              expectedEpoch,
              cache,
              bridgeId,
            )
              .then((restoredResult) => {
                this.finalizeSessionLoad(
                  bridgeId,
                  loadedSid,
                  cache,
                  primaryEntry,
                  msg,
                  restoredResult,
                  expectedEpoch,
                );
              })
              .catch(() => {
                this.finalizeSessionLoad(
                  bridgeId,
                  loadedSid,
                  cache,
                  primaryEntry,
                  msg,
                  rawResult,
                  expectedEpoch,
                );
              });
          } else {
            this.finalizeSessionLoad(
              msg.id,
              loadedSid,
              cache,
              primaryEntry,
              msg,
              rawResult,
              expectedEpoch,
            );
          }
          return;
        }
        // Session was closed/deleted or superseded by a newer load while this
        // `session/load` was in flight — still reply to the primary caller so
        // its JSON-RPC request never hangs.
        if (primaryEntry && primaryEntry.ws.readyState === SOCKET_OPEN) {
          primaryEntry.ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: primaryEntry.origId,
              error: msg.error ?? { code: -32000, message: 'Session load superseded or closed' },
            }),
          );
        }
        return;
      }

      // Handle completion of in-flight session/prompt (supports concurrent steer prompts).
      const promptEntry = this.activePromptByBridgeId.get(msg.id);
      const promptSid = promptEntry?.sessionId;
      let turnSettled = false;
      if (promptEntry && promptSid) {
        this.activePromptByBridgeId.delete(msg.id);
        const cache = this.sessionCaches.get(promptSid);
        if (cache) {
          cache.activePromptReqIds.delete(msg.id);
          if (cache.activePromptReqIds.size === 0) {
            turnSettled = true;
            const shouldMergeLiveUpdates =
              cache.loadingReqId === null &&
              promptEntry.loadGeneration === cache.loadGeneration &&
              !msg.error;
            if (shouldMergeLiveUpdates) {
              for (const u of cache.liveUpdates) {
                this.pushCachedEntry(cache.historyUpdates, u);
              }
            } else if (msg.error && cache.liveUpdates.length > 0) {
              // Partial output was streamed before the prompt failed/cancelled;
              // invalidate full history so subsequent loads re-fetch cleanly
              // from `agy acp` instead of serving a truncated replay cache.
              cache.hasFullHistory = false;
              cache.roundIndexCacheKey = null;
              cache.roundIndexCache = null;
            }
            cache.liveUpdates = [];
          }
        } else {
          turnSettled = true;
        }
      }

      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);

        if (entry.method === 'initialize' && !msg.error) {
          this.initialized = true;
          // Flush only non-session-scoped requests on init; session-scoped requests
          // flush right after `session/load` completes so `resetSession` never cancels them.
          setTimeout(() => this.flushPendingAgentRequestsTo(entry.ws, { onlyGlobal: true }), 0);
        }

        const result = msg.result as Record<string, unknown> | undefined;
        let createdCache: SessionReplayCache | undefined;
        if (
          (entry.method === 'session/new' || entry.method === 'session/fork') &&
          result &&
          typeof result.sessionId === 'string'
        ) {
          this.sessionOwners.set(result.sessionId, entry.ws);
          this.markSessionLoaded(result.sessionId, entry.ws);
          this.touchedSessionIds.add(result.sessionId);
          const cache = this.getOrCreateCache(result.sessionId);
          cache.loadGeneration = Math.max(1, cache.loadGeneration);
          cache.loadResult = result;
          if (entry.method === 'session/new') {
            cache.hasFullHistory = true;
          }
          if (Array.isArray(result.configOptions)) {
            const extracted = extractPersistedConfigFromOptions(result.configOptions);
            if (extracted) void saveSessionConfig(result.sessionId, extracted);
          }
          createdCache = cache;
        }

        if (
          entry.method === 'session/set_config_option' &&
          !msg.error &&
          entry.sessionId &&
          result &&
          Array.isArray(result.configOptions)
        ) {
          const cfgSid = entry.sessionId;
          const cache = this.getOrCreateCache(cfgSid);
          cache.loadResult = {
            ...(cache.loadResult ?? {}),
            configOptions: result.configOptions,
          };
          const extracted = extractPersistedConfigFromOptions(result.configOptions);
          if (extracted) {
            void saveSessionConfig(cfgSid, extracted);
          }
          this.broadcastSessionConfigOptions(cfgSid, cache, result.configOptions, {
            excludeWs: entry.ws,
          });
        }

        if (entry.ws.readyState === SOCKET_OPEN) {
          if (entry.method === 'initialize' && !msg.error && result && typeof result === 'object') {
            const existingMeta =
              result._meta && typeof result._meta === 'object'
                ? (result._meta as Record<string, unknown>)
                : {};
            entry.ws.send(
              JSON.stringify({
                ...msg,
                id: entry.origId,
                result: {
                  ...result,
                  _meta: {
                    ...existingMeta,
                    acpBridge: {
                      epoch: this.bridgeEpoch,
                      incrementalSync: true,
                      windowedHistory: true,
                      selfContainedRounds: true,
                      activityPush: true,
                    },
                  },
                },
              }),
            );
            void this.refreshAndBroadcastActivity(entry.ws);
          } else if (createdCache && !msg.error && result && typeof result === 'object') {
            entry.ws.send(
              JSON.stringify({
                ...msg,
                id: entry.origId,
                result: this.withSyncMeta(result, createdCache),
              }),
            );
          } else if (promptSid && !turnSettled && !msg.error && result && typeof result === 'object') {
            const existingMeta =
              result._meta && typeof result._meta === 'object'
                ? (result._meta as Record<string, unknown>)
                : {};
            entry.ws.send(
              JSON.stringify({
                ...msg,
                id: entry.origId,
                result: {
                  ...result,
                  _meta: { ...existingMeta, acpActivePromptRemaining: true },
                },
              }),
            );
          } else {
            entry.ws.send(JSON.stringify({ ...msg, id: entry.origId }));
          }
        }
      }

      // On ANY prompt reply (normal turn or steer), persist & broadcast THIS
      // session's full authoritative `configOptions` (model, thought_level,
      // tool permission mode, toggles, etc.) so every frontend stays in sync.
      if (promptSid) {
        const promptCache = this.sessionCaches.get(promptSid);
        if (
          promptCache &&
          Array.isArray(promptCache.loadResult?.configOptions) &&
          promptCache.loadResult.configOptions.length > 0
        ) {
          const opts = promptCache.loadResult.configOptions as unknown[];
          const extracted = extractPersistedConfigFromOptions(opts);
          if (extracted) {
            void saveSessionConfig(promptSid, extracted);
          }
          this.broadcastSessionConfigOptions(promptSid, promptCache, opts, {
            skipIfUnchanged: true,
          });
        }
      }

      if (promptSid && turnSettled) {
        this.prunePendingRequestsForSession(promptSid);
        const result = msg.result as Record<string, unknown> | undefined;
        const finishedLine = JSON.stringify({
          jsonrpc: '2.0',
          method: '_acp/prompt_finished',
          params: {
            sessionId: promptSid,
            stopReason:
              typeof result?.stopReason === 'string'
                ? result.stopReason
                : msg.error
                  ? 'error'
                  : 'end_turn',
          },
        });
        for (const client of this.clients) {
          if (client === entry?.ws) continue;
          if (client.readyState === SOCKET_OPEN) {
            client.send(finishedLine);
          }
        }
        this.scheduleActivityBroadcast();
      }
      return;
    }

    // Agent -> client request (permission prompt, fs read/write, terminal, elicitation).
    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      const params = msg.params as Record<string, unknown> | undefined;
      const sid = params && typeof params.sessionId === 'string' ? params.sessionId : undefined;
      // Session-scoped requests MUST only go to a socket that has loaded that session;
      // otherwise buffer with `sentTo: null` until a tab loads the session (the sidebar
      // still shows the pending-permission indicator via `/api/sessions/activity`).
      const target = sid
        ? this.findLoadedSocketForSession(sid)
        : (this.lastActiveWs && this.lastActiveWs.readyState === SOCKET_OPEN ? this.lastActiveWs : null) ??
          Array.from(this.clients).find((c) => c.readyState === SOCKET_OPEN) ??
          null;

      const idKey = String(msg.id);
      const sentTo = target && target.readyState === SOCKET_OPEN ? target : null;
      const toolCallId = extractPermissionToolCallId(params);
      this.pendingAgentRequests.set(idKey, {
        idKey,
        sessionId: sid,
        ...(toolCallId ? { toolCallId } : {}),
        method: msg.method,
        line,
        sentTo,
        deliveredTo: new Set(sentTo ? [sentTo] : []),
      });

      if (sentTo) {
        sentTo.send(line);
      }
      if (msg.method.includes('permission') || msg.method.includes('elicitation')) {
        this.scheduleActivityBroadcast();
      }
      return;
    }

    // Agent -> client notification (e.g. session/update): cache for reload replay.
    if (msg.method === 'session/update') {
      const params = msg.params as Record<string, unknown> | undefined;
      const sid = params && typeof params.sessionId === 'string' ? params.sessionId : undefined;
      const updateObj = params?.update as Record<string, unknown> | undefined;
      const sessionUpdate = typeof updateObj?.sessionUpdate === 'string' ? updateObj.sessionUpdate : undefined;
      if (sid) {
        const cache = this.sessionCaches.get(sid);
        if (cache) {
          cache.lastTouchedAt = Date.now();
          if (cache.loadingReqId !== null) {
            // History replay updates belong ONLY to the loading client (and waiters
            // will receive the buffered history when load finishes). Never broadcast
            // replay updates to other already-loaded tabs, or they duplicate history!
            this.pushBounded(cache.historyUpdates, line, msg);
            if (cache.loadingWs && cache.loadingWs.readyState === SOCKET_OPEN) {
              cache.loadingWs.send(line);
            }
            return;
          }

          const { line: stampedLine } = this.recordDeltaUpdate(cache, msg);
          this.touchedSessionIds.add(sid);
          if (
            (sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update') &&
            updateObj
          ) {
            this.observeToolCallUpdate(sid, updateObj);
            this.scheduleActivityBroadcast();
          }
          if (cache.activePromptReqIds.size > 0) {
            this.pushBounded(cache.liveUpdates, stampedLine, msg);
          } else {
            this.pushBounded(cache.historyUpdates, stampedLine, msg);
          }

          if (
            sessionUpdate === 'config_option_update' &&
            Array.isArray(updateObj?.configOptions)
          ) {
            cache.loadResult = {
              ...(cache.loadResult ?? {}),
              configOptions: updateObj.configOptions,
            };
            cache.lastBroadcastConfigSig = JSON.stringify(updateObj.configOptions);
            const extracted = extractPersistedConfigFromOptions(updateObj.configOptions);
            if (extracted) {
              void saveSessionConfig(sid, extracted);
            }
          }

          // Deliver live transcript updates ONLY to sockets that have already
          // loaded/created/prompted this session. Broadcasting live chunks to a
          // freshly reconnected socket BEFORE its `session/load` or `_acp/session/sync`
          // reaches the bridge causes tail chunks to arrive out of order.
          if (sessionUpdate && TRANSCRIPT_SESSION_UPDATES.has(sessionUpdate)) {
            const loadedSockets = this.loadedSessionSockets.get(sid);
            if (loadedSockets) {
              for (const sock of loadedSockets) {
                if (sock.readyState === SOCKET_OPEN) {
                  sock.send(stampedLine);
                }
              }
            }
            return;
          }

          const loadedSockets = this.loadedSessionSockets.get(sid);
          for (const client of this.clients) {
            if (client.readyState === SOCKET_OPEN) {
              client.send(loadedSockets?.has(client) ? stampedLine : line);
            }
          }
          return;
        }
        // Uncached session transcript updates must still stay isolated to sockets
        // that have loaded `sid` rather than leaking to unrelated tabs.
        if (sessionUpdate && TRANSCRIPT_SESSION_UPDATES.has(sessionUpdate)) {
          const loadedSockets = this.loadedSessionSockets.get(sid);
          if (loadedSockets) {
            for (const sock of loadedSockets) {
              if (sock.readyState === SOCKET_OPEN) {
                sock.send(line);
              }
            }
          }
          return;
        }
      }
    }

    for (const client of this.clients) {
      if (client.readyState === SOCKET_OPEN) {
        client.send(line);
      }
    }
  }
}
