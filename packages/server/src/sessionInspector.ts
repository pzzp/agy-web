import { execFile, spawnSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SessionSubagentInfo {
  sessionId: string;
  role: string;
  typeName?: string;
  status: 'running' | 'completed';
  createdAt?: string;
  logPath?: string;
}

export interface SessionBackgroundTaskInfo {
  taskId: string;
  toolCallId?: string;
  summary: string;
  commandLine?: string;
  status: 'running' | 'completed' | 'cancelled';
  createdAt?: string;
  completedAt?: string;
  logPath?: string;
  tail?: string;
  pid?: number;
}

export interface LiveAgyTask {
  pid: number;
  pgid: number;
  sessionId: string;
  rootSessionId?: string;
  stepIndex?: number;
  taskId: string;
  toolCallId?: string;
  summary: string;
  commandLine?: string;
  isDaemon?: boolean;
  logPath?: string;
  hasTaskLog: boolean;
  startedAt?: string;
}

export interface TrackedAcpTask {
  sessionId: string;
  taskId: string;
  toolCallId?: string;
  summary: string;
  commandLine?: string;
  logPath?: string;
  isSchedule?: boolean;
  createdAtMs: number;
  expiresAtMs?: number;
}

export interface RuntimeAuthorityContext {
  agentPid?: number | null;
  agentStartedAtMs?: number | null;
  liveTasks?: readonly LiveAgyTask[];
  trackedTasks?: readonly TrackedAcpTask[];
  touchedSessionIds?: ReadonlySet<string>;
  activePromptIds?: ReadonlySet<string>;
  dismissedSchedules?: ReadonlySet<string>;
  dismissedSubagents?: ReadonlySet<string>;
  /** Optional output set populated by `inspectSessionsActivity` with `${sessionId}:${taskId}` keys still alive. */
  aliveTrackedTaskKeys?: Set<string>;
}

export interface KillTaskResult {
  ok: boolean;
  taskId?: string;
  killedPids: number[];
  status?: 'completed' | 'cancelled';
  alreadyExited?: boolean;
  isSchedule?: boolean;
  message: string;
}

export interface SessionUsageSnapshot {
  used: number;
  size: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  model?: string;
}

export interface SessionArtifactItem {
  path: string;
  name: string;
  relPath: string;
  kind: 'artifact' | 'edited_file' | 'scratch';
  size?: number;
  modifiedAt?: string;
}

export interface SessionRuntimeInfo {
  subagents: SessionSubagentInfo[];
  tasks: SessionBackgroundTaskInfo[];
  usage?: SessionUsageSnapshot;
  activePrompt?: boolean;
  editedFiles?: string[];
}

export interface SessionActivitySummary {
  runningTasks: number;
  runningSubagents: number;
  activePrompt: boolean;
  pendingPermission?: boolean;
}

export interface SessionSearchHit {
  sessionId: string;
  snippet: string;
  matchCount: number;
}

export interface SessionInternalEvent {
  stepIndex: number;
  kind: 'compaction' | 'agent_message' | 'system_notice';
  /** 0-based count of USER_INPUT steps strictly before this event (maps directly to ChatView rounds). */
  userTurnIndex: number;
  /** `step_index` of the USER_INPUT step that opened this event's turn, used for drift-free timeline placement. */
  turnStartStepIndex?: number;
  createdAt?: string;
  sender?: string;
  senderLabel?: string;
  content: string;
  truncated?: boolean;
  tokens?: {
    input?: number;
    cacheRead?: number;
    output?: number;
  };
}

export interface ActiveRuleFileInfo {
  path: string;
  label: string;
  scope: 'global' | 'workspace';
  content: string;
}

export interface SessionInternalEventsResponse {
  events: SessionInternalEvent[];
  rules: ActiveRuleFileInfo[];
  /** Actual `_meta.antigravity.systemPrompt.append` persisted for this session (including inherited subagents), if any. */
  systemPromptAppend?: string | null;
}

interface TranscriptTaskRecord extends SessionBackgroundTaskInfo {
  isSchedule: boolean;
  createdAtMs?: number;
}

interface TranscriptAccumulator {
  pendingCommandMeta: Array<{ commandLine: string; summary?: string }>;
  tasksMap: Map<string, TranscriptTaskRecord>;
  oneShotTimerIds: Set<string>;
  editedFilesSet: Set<string>;
  userTurnCount: number;
  currentTurnStartStepIndex?: number;
  internalEvents: SessionInternalEvent[];
  latestUsage?: SessionUsageSnapshot;
}

interface CachedTranscriptParse {
  ino: number;
  mtimeMs: number;
  size: number;
  byteOffset: number;
  lastAccess: number;
  acc: TranscriptAccumulator;
  tasks: TranscriptTaskRecord[];
  usage?: SessionUsageSnapshot;
  editedFiles: string[];
}

export interface TranscriptEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  exit_code?: number | null;
  created_at?: string;
  content?: string;
  truncated_fields?: string[];
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  tool_calls?: Array<{
    name?: string;
    args?: Record<string, unknown>;
    arguments?: Record<string, unknown>;
  }>;
}

interface SubagentDescriptorFile {
  conversationId?: string;
  subagentDescriptor?: {
    typeName?: string;
    role?: string;
  };
  state?: string;
  spawnStepIndex?: number;
}

interface ProcStatEntry {
  pid: number;
  comm: string;
  ppid: number;
  pgid: number;
  startTicks: number;
}

const MAX_TRANSCRIPT_CACHE = 600;
const transcriptParseCache = new Map<string, CachedTranscriptParse>();
const transcriptParseInFlight = new Map<string, Promise<CachedTranscriptParse | null>>();

interface CachedSubagentDescriptor {
  fileName: string;
  metaMtimeMs: number;
  metaSize: number;
  childId: string;
  role: string;
  typeName?: string;
  state?: string;
  createdAt: string;
  sortKey: number;
  childTranscriptPath: string;
  lastChildMtimeMs?: number;
  lastChildSize?: number;
  lastChildTerminal?: boolean;
}

interface CachedSubagentDir {
  dirPath: string;
  dirMtimeMs: number;
  entries: Map<string, CachedSubagentDescriptor>;
  lastAccess: number;
}

const MAX_SUBAGENT_DIR_CACHE = 400;
const subagentDirCache = new Map<string, CachedSubagentDir>();
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LIFETIME_CLOCK_SKEW_MS = 2000;
const LINUX_USER_HZ = 100;
const TERMINAL_PLANNER_STATUSES = new Set(['DONE', 'CANCELED', 'CANCELLED', 'ERROR', 'FAILED']);
const UUID_SENDER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBAGENT_IDLE_PREFIX_RE = /^Subagent\s+([0-9a-f-]{8,64})\s+has gone idle\./i;
const MAX_RULE_FILE_BYTES = 24_000;
const MAX_FULL_EVENT_CHARS = 128 * 1024;

// Process-scoped in-memory dismisses for in-process timers/subagents with no OS PID.
// Keyed by current `agentPid` so restarting `agy acp` automatically discards old entries.
let dismissedScopePid: number | null = null;
const dismissedSchedules = new Set<string>();
const dismissedSubagents = new Set<string>();

let cachedBootTimeSec: number | null = null;
const procStartTimeCache = new Map<number, number>();

function syncDismissScope(agentPid?: number | null): void {
  if (!agentPid || agentPid <= 1) {
    if (dismissedScopePid !== null || dismissedSchedules.size > 0 || dismissedSubagents.size > 0) {
      dismissedScopePid = null;
      dismissedSchedules.clear();
      dismissedSubagents.clear();
    }
    return;
  }
  if (dismissedScopePid !== agentPid) {
    dismissedScopePid = agentPid;
    dismissedSchedules.clear();
    dismissedSubagents.clear();
  }
}

export function isSafeSessionId(id: string): boolean {
  return /^[A-Za-z0-9_-]{8,128}$/.test(id) && !UNSAFE_OBJECT_KEYS.has(id);
}

export function isSafeSubagentId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id) && !UNSAFE_OBJECT_KEYS.has(id);
}

function normalizeTaskId(taskId: string): string {
  const trimmed = taskId.trim();
  return trimmed.includes('/') ? trimmed.split('/').pop()! : trimmed;
}

export function getBrainRoot(): string {
  return process.env.AGY_BRAIN_DIR ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain');
}

function getConversationsRoot(): string {
  const override = process.env.AGY_CONVERSATIONS_DIR?.trim();
  if (override) return override;
  return join(dirname(getBrainRoot()), 'conversations');
}

const ACP_SYSTEM_PROMPT_KEY_BYTES = Buffer.from('acp_system_prompt', 'utf-8');
const MAX_CACHED_SYSTEM_PROMPTS = 200;
const systemPromptCache = new Map<
  string,
  { mtimeMs: number; size: number; value: string | null }
>();

/**
 * Extract the persisted `acp_system_prompt` value from an `agy`
 * `trajectory_metadata_blob` protobuf payload (`0x0a 0x11 "acp_system_prompt" 0x12 <varint-len> <utf8>`).
 */
export function extractAcpSystemPromptFromBlob(raw: Uint8Array): string | null {
  const key = ACP_SYSTEM_PROMPT_KEY_BYTES;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(key, pos);
    if (idx === -1) return null;
    if (idx >= 2 && buf[idx - 2] === 0x0a && buf[idx - 1] === key.length) {
      let p = idx + key.length;
      if (p < buf.length && buf[p] === 0x12) {
        p += 1;
        let len = 0;
        let shift = 0;
        let ok = false;
        while (p < buf.length && shift < 35) {
          const byte = buf[p++];
          len |= (byte & 0x7f) << shift;
          if ((byte & 0x80) === 0) {
            ok = true;
            break;
          }
          shift += 7;
        }
        if (ok && len > 0 && p + len <= buf.length) {
          const text = buf.subarray(p, p + len).toString('utf-8').trim();
          if (text) {
            return text.length > MAX_RULE_FILE_BYTES
              ? `${text.slice(0, MAX_RULE_FILE_BYTES)}\n\n…[truncated]`
              : text;
          }
        }
      }
    }
    pos = idx + key.length;
  }
  return null;
}

async function readSessionSystemPromptAppend(sessionId: string): Promise<string | null> {
  if (!isSafeSessionId(sessionId)) return null;
  const dbPath = join(getConversationsRoot(), `${sessionId}.db`);
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(dbPath);
    if (!st.isFile() || st.size === 0) return null;
  } catch {
    return null;
  }

  const cached = systemPromptCache.get(sessionId);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    systemPromptCache.delete(sessionId);
    systemPromptCache.set(sessionId, cached);
    return cached.value;
  }

  let value: string | null = null;
  let db: { prepare(sql: string): { get(): unknown }; close(): void } | null = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const conn = new DatabaseSync(dbPath, { readOnly: true });
    db = conn;
    const row = conn.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get() as
      | { data?: Uint8Array | null }
      | undefined;
    if (row?.data instanceof Uint8Array) {
      value = extractAcpSystemPromptFromBlob(row.data);
    }
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
  }

  systemPromptCache.delete(sessionId);
  systemPromptCache.set(sessionId, { mtimeMs: st.mtimeMs, size: st.size, value });
  while (systemPromptCache.size > MAX_CACHED_SYSTEM_PROMPTS) {
    const oldest = systemPromptCache.keys().next().value;
    if (oldest === undefined) break;
    systemPromptCache.delete(oldest);
  }
  return value;
}

function stripQuotes(val: unknown): string {
  if (typeof val !== 'string') return '';
  return val.replace(/^["']|["']$/g, '').trim();
}

function parseToolArgString(val: unknown): string {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // Fall back to quote stripping
    }
  }
  return stripQuotes(trimmed);
}

function estimateContextWindow(model?: string): number {
  const m = (model ?? '').toLowerCase();
  if (m.includes('gemini')) return 1_000_000;
  if (m.includes('claude')) return 200_000;
  if (m.includes('gpt-4.1') || m.includes('gpt-5')) return 400_000;
  if (m.includes('deepseek')) return 128_000;
  return 200_000;
}

function extractLeadingJsonArray(text: string): unknown[] | null {
  const start = text.indexOf('[');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1)) as unknown;
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function mapTerminalTaskStatus(rawStatus: string): 'completed' | 'cancelled' | null {
  const upper = rawStatus.trim().toUpperCase();
  if (upper === 'CANCELED' || upper === 'CANCELLED' || upper === 'KILLED' || upper === 'STOPPED') {
    return 'cancelled';
  }
  if (
    upper === 'DONE' ||
    upper === 'COMPLETED' ||
    upper === 'FINISHED' ||
    upper === 'FAILED' ||
    upper === 'EXITED' ||
    upper === 'ERROR'
  ) {
    return 'completed';
  }
  return null;
}

function extractSystemMessageBody(block: string): string {
  const m = block.match(/\bcontent=([\s\S]*)$/);
  return (m ? m[1] : block).replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
}

function stripToolTimestampHeader(content: string): string {
  let rest = content;
  for (let i = 0; i < 3; i++) {
    const m = rest.match(/^(?:Created At|Completed At):[^\n]*\r?\n/);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  return rest;
}

function taskBelongsToSession(fullTaskId: string, sessionId: string): boolean {
  const slashIdx = fullTaskId.indexOf('/');
  if (slashIdx < 0) return true;
  return fullTaskId.slice(0, slashIdx) === sessionId;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readBootTimeSec(): Promise<number | null> {
  if (cachedBootTimeSec !== null) return cachedBootTimeSec;
  try {
    const raw = await readFile('/proc/stat', 'utf-8');
    for (const line of raw.split('\n')) {
      if (line.startsWith('btime ')) {
        const val = Number.parseInt(line.slice(6).trim(), 10);
        if (Number.isFinite(val) && val > 0) {
          cachedBootTimeSec = val;
          return val;
        }
      }
    }
  } catch {
    // Non-Linux host without /proc
  }
  return null;
}

function parseProcStatLine(pid: number, statRaw: string): ProcStatEntry | null {
  const openParen = statRaw.indexOf('(');
  const closeParen = statRaw.lastIndexOf(')');
  if (openParen === -1 || closeParen === -1 || closeParen <= openParen) return null;
  const comm = statRaw.slice(openParen + 1, closeParen);
  const fields = statRaw.slice(closeParen + 2).trim().split(/\s+/);
  // fields[0]=state, fields[1]=ppid, fields[2]=pgrp, fields[19]=starttime (field 22 1-indexed)
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const startTicks = Number(fields[19]);
  if (!Number.isFinite(ppid) || !Number.isFinite(pgid)) return null;
  return { pid, comm, ppid, pgid, startTicks: Number.isFinite(startTicks) ? startTicks : 0 };
}

/**
 * Read a Linux process's boot-epoch start time in milliseconds from `/proc/<pid>/stat`.
 * Returns `null` when `/proc` is unavailable or the PID does not exist.
 */
export async function readProcessStartTimeMs(pid?: number | null): Promise<number | null> {
  if (!pid || pid <= 1) return null;
  const cached = procStartTimeCache.get(pid);
  if (cached !== undefined && isProcessAlive(pid)) return cached;
  try {
    const [statRaw, btime] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf-8'),
      readBootTimeSec(),
    ]);
    if (btime === null) return null;
    const parsed = parseProcStatLine(pid, statRaw);
    if (!parsed || parsed.startTicks <= 0) return null;
    const ms = Math.round((btime + parsed.startTicks / LINUX_USER_HZ) * 1000);
    procStartTimeCache.set(pid, ms);
    if (procStartTimeCache.size > 64) {
      const oldest = procStartTimeCache.keys().next().value;
      if (oldest !== undefined) procStartTimeCache.delete(oldest);
    }
    return ms;
  } catch {
    procStartTimeCache.delete(pid);
    return null;
  }
}

function extractShellCmdText(argv: string[]): string {
  let cmdText = argv.join(' ');
  if (argv.length >= 3 && /(?:^|\/)(?:ba|z|da|a)?sh$/.test(argv[0])) {
    const scanEnd = Math.min(argv.length - 1, 6);
    for (let i = 1; i < scanEnd; i++) {
      const arg = argv[i];
      if (arg === '--' || !arg.startsWith('-')) break;
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg) && argv[i + 1]) {
        cmdText = argv[i + 1];
        break;
      }
    }
  }
  return cmdText;
}

/**
 * Pure parser for `/proc/<pid>/environ` + `/proc/<pid>/cmdline` of a direct child
 * spawned by `agy acp`. Extracts authoritative session ownership, stepIndex (`task-<N>`),
 * toolCallId, commandLine, and summary from `ANTIGRAVITY_SOURCE_METADATA`.
 */
export function parseAgyChildEnviron(
  environRaw: Buffer | string,
  cmdlineArgv: readonly string[],
  pid: number,
  pgid: number,
  options?: { startedAtMs?: number | null; brainRoot?: string },
): LiveAgyTask | null {
  const text = Buffer.isBuffer(environRaw) ? environRaw.toString('utf-8') : environRaw;
  let conversationId = '';
  let rootConversationId = '';
  let sourceMetadataRaw = '';

  for (const entry of text.split('\0')) {
    if (!entry) continue;
    if (entry.startsWith('ANTIGRAVITY_CONVERSATION_ID=')) {
      conversationId = entry.slice('ANTIGRAVITY_CONVERSATION_ID='.length).trim();
    } else if (entry.startsWith('ANTIGRAVITY_ROOT_CONVERSATION_ID=')) {
      rootConversationId = entry.slice('ANTIGRAVITY_ROOT_CONVERSATION_ID='.length).trim();
    } else if (entry.startsWith('ANTIGRAVITY_SOURCE_METADATA=')) {
      sourceMetadataRaw = entry.slice('ANTIGRAVITY_SOURCE_METADATA='.length).trim();
    }
  }

  let stepIndex: number | undefined;
  let toolCallId: string | undefined;
  let commandLine: string | undefined;
  let summary: string | undefined;
  let isDaemon: boolean | undefined;

  if (sourceMetadataRaw) {
    try {
      const meta = JSON.parse(sourceMetadataRaw) as {
        tool?: {
          conversationId?: string;
          stepIndex?: number;
          toolCall?: { id?: string; name?: string; argumentsJson?: string };
        };
      };
      if (!conversationId && typeof meta.tool?.conversationId === 'string') {
        conversationId = meta.tool.conversationId.trim();
      }
      if (typeof meta.tool?.stepIndex === 'number' && Number.isInteger(meta.tool.stepIndex)) {
        stepIndex = meta.tool.stepIndex;
      }
      if (typeof meta.tool?.toolCall?.id === 'string' && meta.tool.toolCall.id.trim()) {
        toolCallId = meta.tool.toolCall.id.trim();
      }
      const rawArgs = meta.tool?.toolCall?.argumentsJson;
      if (typeof rawArgs === 'string' && rawArgs.trim()) {
        try {
          const args = JSON.parse(rawArgs) as Record<string, unknown>;
          if (typeof args.CommandLine === 'string' && args.CommandLine.trim()) {
            commandLine = args.CommandLine.trim();
          }
          if (typeof args.toolSummary === 'string' && args.toolSummary.trim()) {
            summary = args.toolSummary.trim();
          }
          if (typeof args.IsDaemon === 'boolean') {
            isDaemon = args.IsDaemon;
          }
        } catch {
          // Malformed argumentsJson — fall back to cmdline
        }
      }
    } catch {
      // Malformed source metadata
    }
  }

  if (!conversationId || !isSafeSessionId(conversationId)) {
    return null;
  }

  const fallbackCmd = extractShellCmdText([...cmdlineArgv]).trim();
  const resolvedCommandLine = commandLine || fallbackCmd || undefined;
  const taskId = stepIndex !== undefined ? `task-${stepIndex}` : `pid-${pid}`;
  const resolvedSummary = summary || (resolvedCommandLine ? resolvedCommandLine.slice(0, 120) : taskId);
  const brainRoot = options?.brainRoot ?? getBrainRoot();
  const logPath =
    stepIndex !== undefined
      ? join(brainRoot, conversationId, '.system_generated', 'tasks', `${taskId}.log`)
      : undefined;
  const hasTaskLog = Boolean(logPath && existsSync(logPath));

  return {
    pid,
    pgid,
    sessionId: conversationId,
    ...(rootConversationId && rootConversationId !== conversationId
      ? { rootSessionId: rootConversationId }
      : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    taskId,
    ...(toolCallId ? { toolCallId } : {}),
    summary: resolvedSummary,
    ...(resolvedCommandLine ? { commandLine: resolvedCommandLine } : {}),
    ...(isDaemon !== undefined ? { isDaemon } : {}),
    ...(logPath ? { logPath } : {}),
    hasTaskLog,
    ...(options?.startedAtMs ? { startedAt: new Date(options.startedAtMs).toISOString() } : {}),
  };
}

interface RawChildProc {
  stat: ProcStatEntry;
  argv: string[];
  cmdText: string;
  liveTask: LiveAgyTask | null;
}

/**
 * Windows direct-child process lookup via `Get-CimInstance Win32_Process`.
 * Returns `children` with `cmdText` (WMI does not expose cross-process env vars,
 * so `liveTask` is null and Windows liveness / unique-target termination match on `cmdText`).
 */
async function scanWindowsDirectChildren(
  preferredAgentPid?: number | null,
): Promise<{ agyPids: Set<number>; children: RawChildProc[]; procAvailable: boolean }> {
  const agyPids = new Set<number>();
  if (!preferredAgentPid || preferredAgentPid <= 1 || !isProcessAlive(preferredAgentPid)) {
    return { agyPids, children: [], procAvailable: false };
  }
  agyPids.add(preferredAgentPid);
  try {
    const psCmd = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${preferredAgentPid}" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { timeout: 3500, windowsHide: true },
    );
    const trimmed = stdout.trim();
    if (!trimmed) {
      return { agyPids, children: [], procAvailable: true };
    }
    const rawParsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(rawParsed) ? rawParsed : [rawParsed];
    const children: RawChildProc[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as { ProcessId?: unknown; CommandLine?: unknown };
      const pid = typeof r.ProcessId === 'number' ? r.ProcessId : Number(r.ProcessId);
      if (!Number.isInteger(pid) || pid <= 1) continue;
      const cmdLine = typeof r.CommandLine === 'string' ? r.CommandLine.trim() : '';
      children.push({
        stat: { pid, comm: '', ppid: preferredAgentPid, pgid: pid, startTicks: 0 },
        argv: cmdLine ? [cmdLine] : [],
        cmdText: cmdLine,
        liveTask: null,
      });
    }
    return { agyPids, children, procAvailable: true };
  } catch {
    return { agyPids, children: [], procAvailable: false };
  }
}

/**
 * Two-phase Linux `/proc` scan (or Windows `Win32_Process` lookup) scoped
 * strictly to direct children of `agy acp`.
 */
async function scanAgyDirectChildren(
  preferredAgentPid?: number | null,
): Promise<{ agyPids: Set<number>; children: RawChildProc[]; procAvailable: boolean }> {
  if (process.platform === 'win32') {
    return scanWindowsDirectChildren(preferredAgentPid);
  }
  let names: string[];
  try {
    names = await readdir('/proc');
  } catch {
    return { agyPids: new Set(), children: [], procAvailable: false };
  }

  const stats: ProcStatEntry[] = [];
  await Promise.all(
    names.map(async (name) => {
      if (!/^\d+$/.test(name)) return;
      const pid = Number(name);
      try {
        const statRaw = await readFile(`/proc/${pid}/stat`, 'utf-8');
        const parsed = parseProcStatLine(pid, statRaw);
        if (parsed) stats.push(parsed);
      } catch {
        // Process exited concurrently
      }
    }),
  );

  const agyPids = new Set<number>();
  if (preferredAgentPid && preferredAgentPid > 1 && isProcessAlive(preferredAgentPid)) {
    agyPids.add(preferredAgentPid);
  }
  if (agyPids.size === 0) {
    const maybeAgy = stats.filter((s) => /^(?:agy|node)$/i.test(s.comm) || s.comm.includes('agy'));
    await Promise.all(
      maybeAgy.map(async (s) => {
        try {
          const raw = await readFile(`/proc/${s.pid}/cmdline`, 'utf-8');
          const argv = raw.split('\0').filter(Boolean);
          if (argv.length === 0) return;
          const joined = argv.join(' ');
          if ((/(?:^|\/)agy\b/.test(argv[0]) && argv.includes('acp')) || joined.includes('/agy acp')) {
            agyPids.add(s.pid);
          }
        } catch {
          // Process exited concurrently
        }
      }),
    );
  }

  if (agyPids.size === 0) {
    return { agyPids, children: [], procAvailable: true };
  }

  const btime = await readBootTimeSec();
  const directChildStats = stats.filter((s) => agyPids.has(s.ppid));
  const rawChildren = await Promise.all(
    directChildStats.map(async (s): Promise<RawChildProc | null> => {
      try {
        const [cmdRaw, envBuf] = await Promise.all([
          readFile(`/proc/${s.pid}/cmdline`, 'utf-8').catch(() => ''),
          readFile(`/proc/${s.pid}/environ`).catch(() => Buffer.alloc(0)),
        ]);
        const argv = cmdRaw.split('\0').filter(Boolean);
        const startedAtMs =
          btime !== null && s.startTicks > 0
            ? Math.round((btime + s.startTicks / LINUX_USER_HZ) * 1000)
            : null;
        const liveTask =
          envBuf.length > 0 ? parseAgyChildEnviron(envBuf, argv, s.pid, s.pgid, { startedAtMs }) : null;
        return {
          stat: s,
          argv,
          cmdText: extractShellCmdText(argv),
          liveTask,
        };
      } catch {
        return null;
      }
    }),
  );

  return {
    agyPids,
    children: rawChildren.filter((c): c is RawChildProc => c !== null),
    procAvailable: true,
  };
}

/**
 * Scan all currently-alive shell commands spawned by `agy acp` directly from Linux `/proc`.
 */
export async function scanLiveAgyTasks(agentPid?: number | null): Promise<LiveAgyTask[]> {
  const { children } = await scanAgyDirectChildren(agentPid);
  return children
    .map((c) => c.liveTask)
    .filter((t): t is LiveAgyTask => t !== null);
}

/**
 * Determine whether the last entry of a subagent's own `transcript.jsonl` represents
 * a settled (idle/terminated) turn rather than an active execution step.
 */
export function isSubagentTranscriptEntryTerminal(entry: TranscriptEntry | null | undefined): boolean {
  if (!entry) return false;
  if (entry.type !== 'PLANNER_RESPONSE') return false;
  const status = typeof entry.status === 'string' ? entry.status.toUpperCase() : '';
  if (!TERMINAL_PLANNER_STATUSES.has(status)) return false;
  return !Array.isArray(entry.tool_calls) || entry.tool_calls.length === 0;
}

async function readLastTranscriptEntry(transcriptPath: string): Promise<TranscriptEntry | null> {
  try {
    const info = await stat(transcriptPath);
    if (!info.isFile() || info.size === 0) return null;
    const readLen = Math.min(info.size, 32 * 1024);
    const offset = Math.max(0, info.size - readLen);
    const fh = await open(transcriptPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, offset);
      const text = buf.subarray(0, bytesRead).toString('utf-8');
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          return JSON.parse(line) as TranscriptEntry;
        } catch {
          // Ignore partial/truncated line at start or EOF
        }
      }
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Inspect subagents of `sessionId` directly from `.system_generated/subagents/*.json`
 * with per-directory & per-descriptor `mtime` caching (so historical descriptors
 * are never re-read once unchanged) and determine liveness via:
 * 1. Structured kill state (`SUBAGENT_STATE_KILLED`)
 * 2. Live OS child processes owned by the subagent (`/proc`)
 * 3. Hard `agy acp` process lifetime boundary (`agentStartedAtMs`)
 * 4. Cached positional tail check of the subagent's own `transcript.jsonl`
 */
async function loadCachedSubagentDescriptors(sessionId: string): Promise<{
  descriptors: CachedSubagentDescriptor[];
  dirChanged: boolean;
  subagentsDir: string;
}> {
  if (!isSafeSessionId(sessionId)) {
    return { descriptors: [], dirChanged: false, subagentsDir: '' };
  }
  const subagentsDir = join(getBrainRoot(), sessionId, '.system_generated', 'subagents');

  let dirStat;
  try {
    dirStat = await stat(subagentsDir);
  } catch {
    subagentDirCache.delete(sessionId);
    return { descriptors: [], dirChanged: false, subagentsDir };
  }

  let dirCache = subagentDirCache.get(sessionId);
  const dirChanged = !dirCache || dirCache.dirPath !== subagentsDir || dirCache.dirMtimeMs !== dirStat.mtimeMs;
  if (dirChanged) {
    let names: string[];
    try {
      names = await readdir(subagentsDir);
    } catch {
      subagentDirCache.delete(sessionId);
      return { descriptors: [], dirChanged: false, subagentsDir };
    }
    const jsonNames = new Set(names.filter((n) => n.endsWith('.json')));
    const prevEntries = dirCache?.dirPath === subagentsDir ? dirCache.entries : new Map<string, CachedSubagentDescriptor>();
    const nextEntries = new Map<string, CachedSubagentDescriptor>();
    let hadIncomplete = false;

    await Promise.all(
      Array.from(jsonNames).map(async (name) => {
        const fullPath = join(subagentsDir, name);
        try {
          const fileStat = await stat(fullPath);
          const prev = prevEntries.get(name);
          if (prev && prev.metaMtimeMs === fileStat.mtimeMs && prev.metaSize === fileStat.size) {
            nextEntries.set(name, prev);
            return;
          }
          const raw = await readFile(fullPath, 'utf-8');
          const meta = JSON.parse(raw) as SubagentDescriptorFile;
          const childId = typeof meta.conversationId === 'string' ? meta.conversationId.trim() : '';
          if (!childId || !isSafeSubagentId(childId)) {
            hadIncomplete = true;
            return;
          }
          const role =
            meta.subagentDescriptor?.role?.trim() ||
            meta.subagentDescriptor?.typeName?.trim() ||
            childId.slice(0, 8);
          const typeName = meta.subagentDescriptor?.typeName?.trim() || undefined;
          const childTranscriptPath = join(
            getBrainRoot(),
            childId,
            '.system_generated',
            'logs',
            'transcript.jsonl',
          );
          nextEntries.set(name, {
            fileName: name,
            metaMtimeMs: fileStat.mtimeMs,
            metaSize: fileStat.size,
            childId,
            role,
            ...(typeName ? { typeName } : {}),
            ...(meta.state ? { state: meta.state } : {}),
            createdAt:
              fileStat.birthtimeMs > 0
                ? new Date(fileStat.birthtimeMs).toISOString()
                : fileStat.mtime.toISOString(),
            sortKey:
              typeof meta.spawnStepIndex === 'number' ? meta.spawnStepIndex : fileStat.mtimeMs,
            childTranscriptPath,
            ...(prev?.childId === childId
              ? {
                  lastChildMtimeMs: prev.lastChildMtimeMs,
                  lastChildSize: prev.lastChildSize,
                  lastChildTerminal: prev.lastChildTerminal,
                }
              : {}),
          });
        } catch {
          // Descriptor may be mid-write; force a rescan on the next poll instead
          // of caching dirMtimeMs and hiding this subagent permanently.
          hadIncomplete = true;
        }
      }),
    );

    dirCache = {
      dirPath: subagentsDir,
      dirMtimeMs: hadIncomplete ? -1 : dirStat.mtimeMs,
      entries: nextEntries,
      lastAccess: Date.now(),
    };
    subagentDirCache.set(sessionId, dirCache);
    if (subagentDirCache.size > MAX_SUBAGENT_DIR_CACHE) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, v] of subagentDirCache) {
        if (v.lastAccess < oldestTs) {
          oldestTs = v.lastAccess;
          oldestKey = k;
        }
      }
      if (oldestKey) subagentDirCache.delete(oldestKey);
    }
  } else {
    dirCache!.lastAccess = Date.now();
  }

  return {
    descriptors: Array.from(dirCache!.entries.values()),
    dirChanged,
    subagentsDir,
  };
}

async function inspectSessionSubagents(
  sessionId: string,
  liveTaskSessions: ReadonlySet<string>,
  agentStartedAtMs: number | null,
  agentPid?: number | null,
  activePromptIds?: ReadonlySet<string>,
  authorityDismissedSubagents?: ReadonlySet<string>,
): Promise<SessionSubagentInfo[]> {
  if (!isSafeSessionId(sessionId)) return [];
  syncDismissScope(agentPid);
  const { descriptors, dirChanged, subagentsDir } = await loadCachedSubagentDescriptors(sessionId);
  if (descriptors.length === 0) return [];

  const cutoff = agentStartedAtMs !== null ? agentStartedAtMs - LIFETIME_CLOCK_SKEW_MS : null;

  const results = await Promise.all(
    descriptors.map(async (desc): Promise<{ info: SessionSubagentInfo; sortKey: number }> => {
      let status: 'running' | 'completed' = 'completed';

      // Re-stat descriptor only for recently active entries whose state could have flipped to KILLED
      // without changing directory mtime (in-place write updates file mtime, not dir mtime).
      if (
        !dirChanged &&
        desc.state !== 'SUBAGENT_STATE_KILLED' &&
        (cutoff === null || desc.metaMtimeMs >= cutoff || (desc.lastChildMtimeMs ?? 0) >= cutoff)
      ) {
        try {
          const fullPath = join(subagentsDir, desc.fileName);
          const freshStat = await stat(fullPath);
          if (freshStat.mtimeMs !== desc.metaMtimeMs || freshStat.size !== desc.metaSize) {
            const raw = await readFile(fullPath, 'utf-8');
            const meta = JSON.parse(raw) as SubagentDescriptorFile;
            desc.metaMtimeMs = freshStat.mtimeMs;
            desc.metaSize = freshStat.size;
            desc.state = meta.state;
          }
        } catch {
          // Keep cached metadata
        }
      }

      const dismissKey = `${sessionId}:${desc.childId}`;
      const isDismissedSubagent =
        authorityDismissedSubagents !== undefined
          ? authorityDismissedSubagents.has(dismissKey)
          : dismissedSubagents.has(dismissKey);
      if (desc.state === 'SUBAGENT_STATE_KILLED') {
        status = 'completed';
      } else if (isDismissedSubagent) {
        status = 'completed';
      } else if (liveTaskSessions.has(desc.childId) || activePromptIds?.has(desc.childId)) {
        status = 'running';
      } else if (
        cutoff !== null &&
        desc.metaMtimeMs < cutoff &&
        desc.lastChildMtimeMs !== undefined &&
        desc.lastChildMtimeMs < cutoff
      ) {
        // Historical subagent already proven older than current `agy acp` process — zero syscalls.
        status = 'completed';
      } else {
        let childStat;
        try {
          childStat = await stat(desc.childTranscriptPath);
        } catch {
          childStat = null;
        }

        const childMtime = childStat?.mtimeMs ?? 0;
        const childSize = childStat?.size ?? 0;

        if (cutoff !== null) {
          if (childMtime < cutoff && desc.metaMtimeMs < cutoff) {
            desc.lastChildMtimeMs = childMtime;
            desc.lastChildSize = childSize;
            desc.lastChildTerminal = true;
            status = 'completed';
          } else if (!childStat || childSize === 0) {
            status = desc.metaMtimeMs >= cutoff ? 'running' : 'completed';
          } else if (
            desc.lastChildMtimeMs === childMtime &&
            desc.lastChildSize === childSize &&
            desc.lastChildTerminal !== undefined
          ) {
            status = desc.lastChildTerminal ? 'completed' : 'running';
          } else {
            const lastEntry = await readLastTranscriptEntry(desc.childTranscriptPath);
            const terminal = isSubagentTranscriptEntryTerminal(lastEntry);
            desc.lastChildMtimeMs = childMtime;
            desc.lastChildSize = childSize;
            desc.lastChildTerminal = terminal;
            status = terminal ? 'completed' : 'running';
          }
        } else if (childStat && childSize > 0) {
          if (
            desc.lastChildMtimeMs === childMtime &&
            desc.lastChildSize === childSize &&
            desc.lastChildTerminal !== undefined
          ) {
            status = desc.lastChildTerminal ? 'completed' : 'running';
          } else {
            const lastEntry = await readLastTranscriptEntry(desc.childTranscriptPath);
            const terminal = isSubagentTranscriptEntryTerminal(lastEntry);
            desc.lastChildMtimeMs = childMtime;
            desc.lastChildSize = childSize;
            desc.lastChildTerminal = terminal;
            status = terminal ? 'completed' : 'running';
          }
        }
      }

      return {
        info: {
          sessionId: desc.childId,
          role: desc.role,
          ...(desc.typeName ? { typeName: desc.typeName } : {}),
          status,
          createdAt: desc.createdAt,
          logPath: desc.childTranscriptPath,
        },
        sortKey: desc.sortKey,
      };
    }),
  );

  return results.sort((a, b) => b.sortKey - a.sortKey).map((r) => r.info);
}

/**
 * Manually dismiss a subagent from the active list for the current `agy acp` process lifetime.
 */
export async function dismissSessionSubagent(
  sessionId: string,
  subagentId: string,
  agentPid?: number | null,
): Promise<{ ok: boolean; message: string }> {
  const cleanSubId = typeof subagentId === 'string' ? subagentId.trim() : '';
  if (!isSafeSessionId(sessionId) || !isSafeSubagentId(cleanSubId)) {
    return { ok: false, message: 'Invalid sessionId or subagentId' };
  }
  syncDismissScope(agentPid);
  dismissedSubagents.add(`${sessionId}:${cleanSubId}`);
  return { ok: true, message: 'Dismissed subagent from active list' };
}

async function readTail(filePath: string, maxBytes = 2048): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return undefined;
    const readLen = Math.min(info.size, maxBytes);
    const offset = Math.max(0, info.size - readLen);
    const handle = await open(filePath, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, offset);
      const slice = buf.subarray(0, bytesRead).toString('utf-8');
      const lines = slice.split(/\r?\n/).filter((l) => l.trim().length > 0);
      return lines.slice(-6).join('\n');
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

function createTranscriptAccumulator(): TranscriptAccumulator {
  return {
    pendingCommandMeta: [],
    tasksMap: new Map(),
    oneShotTimerIds: new Set(),
    editedFilesSet: new Set(),
    userTurnCount: 0,
    currentTurnStartStepIndex: undefined,
    internalEvents: [],
    latestUsage: undefined,
  };
}

function evictTranscriptCacheIfNeeded(): void {
  if (transcriptParseCache.size < MAX_TRANSCRIPT_CACHE) return;
  const entries = Array.from(transcriptParseCache.entries()).sort(
    (a, b) => a[1].lastAccess - b[1].lastAccess,
  );
  const dropCount = Math.max(1, transcriptParseCache.size - MAX_TRANSCRIPT_CACHE + 10);
  for (let i = 0; i < Math.min(dropCount, entries.length); i++) {
    transcriptParseCache.delete(entries[i][0]);
  }
}

/**
 * Incremental parser for historical transcript metadata:
 * token usage, edited files, internal events (compaction / inter-agent messages),
 * historical background tasks (for log viewing), and in-process schedules.
 * Real-time running state of shell commands and subagents is resolved authoritatively
 * from OS `/proc` + `agentStartedAtMs` + `.system_generated/subagents/*.json`.
 */
function applyTranscriptEntry(
  sessionId: string,
  brainDir: string,
  entry: TranscriptEntry,
  acc: TranscriptAccumulator,
): void {
  const { pendingCommandMeta, tasksMap, oneShotTimerIds, editedFilesSet } = acc;

  if (
    typeof entry.input_tokens === 'number' ||
    typeof entry.cache_read_tokens === 'number' ||
    typeof entry.output_tokens === 'number'
  ) {
    const inputTokens = entry.input_tokens ?? 0;
    const cacheReadTokens = entry.cache_read_tokens ?? 0;
    const outputTokens = entry.output_tokens ?? 0;
    const used = inputTokens + cacheReadTokens + outputTokens;
    if (used > 0) {
      acc.latestUsage = {
        used,
        size: estimateContextWindow(entry.model),
        inputTokens,
        cacheReadTokens,
        outputTokens,
        model: entry.model,
      };
    }
  }

  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const args = tc.args ?? tc.arguments ?? {};
      if (tc.name === 'run_command') {
        const commandLine = parseToolArgString(args.CommandLine);
        const summary = parseToolArgString(args.toolSummary) || undefined;
        if (commandLine) {
          pendingCommandMeta.push({ commandLine, summary });
          if (pendingCommandMeta.length > 24) {
            pendingCommandMeta.splice(0, pendingCommandMeta.length - 24);
          }
        }
      } else if (
        tc.name === 'write_file' ||
        tc.name === 'edit_file' ||
        tc.name === 'replace_file_content' ||
        tc.name === 'multi_replace_file_content' ||
        tc.name === 'write_to_file'
      ) {
        const p =
          parseToolArgString(args.Path) ||
          parseToolArgString(args.TargetFile) ||
          parseToolArgString(args.path);
        if (p) editedFilesSet.add(p);
      }
    }
  }

  if (entry.type === 'USER_INPUT') {
    acc.userTurnCount += 1;
    if (typeof entry.step_index === 'number') {
      acc.currentTurnStartStepIndex = entry.step_index;
    }
    return;
  }
  if (entry.type === 'PLANNER_RESPONSE') {
    return;
  }

  const content = typeof entry.content === 'string' ? entry.content : '';
  if (!content) return;

  const isTruncated =
    Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content');
  const turnIndex = Math.max(0, acc.userTurnCount - 1);
  const turnStartField =
    acc.currentTurnStartStepIndex !== undefined
      ? { turnStartStepIndex: acc.currentTurnStartStepIndex }
      : {};

  if (entry.type === 'CHECKPOINT') {
    acc.internalEvents.push({
      stepIndex: entry.step_index ?? 0,
      kind: 'compaction',
      userTurnIndex: turnIndex,
      ...turnStartField,
      createdAt: entry.created_at,
      content: content.trim(),
      ...(isTruncated ? { truncated: true } : {}),
      ...(typeof entry.input_tokens === 'number' ||
      typeof entry.cache_read_tokens === 'number' ||
      typeof entry.output_tokens === 'number'
        ? {
            tokens: {
              input: entry.input_tokens,
              cacheRead: entry.cache_read_tokens,
              output: entry.output_tokens,
            },
          }
        : {}),
    });
    return;
  }

  if (entry.type === 'SYSTEM_MESSAGE' || entry.source === 'SYSTEM') {
    if (content.includes('All your subagents and background tasks have been stopped')) {
      for (const task of tasksMap.values()) {
        if (task.status === 'running') task.status = 'cancelled';
      }
      acc.internalEvents.push({
        stepIndex: entry.step_index ?? 0,
        kind: 'system_notice',
        userTurnIndex: turnIndex,
        ...turnStartField,
        createdAt: entry.created_at,
        sender: 'system',
        content: extractSystemMessageBody(content),
        ...(isTruncated ? { truncated: true } : {}),
      });
      return;
    }

    if (content.includes('[Message]')) {
      for (const block of content.split(/(?=\[Message\])/)) {
        const senderMatch = block.match(/^\[Message\][^\n]*\bsender=([A-Za-z0-9_/-]+)/);
        if (!senderMatch) continue;
        const sender = senderMatch[1].trim();
        const isTaskSender =
          sender.includes('/task-') ||
          (taskBelongsToSession(sender, sessionId) && tasksMap.has(normalizeTaskId(sender)));
        if (taskBelongsToSession(sender, sessionId)) {
          const shortSender = normalizeTaskId(sender);
          const task = tasksMap.get(shortSender);
          if (task) {
            if (block.includes('was canceled') || block.includes('was cancelled')) {
              task.status = 'cancelled';
              if (entry.created_at) task.completedAt = entry.created_at;
            } else if (
              block.includes('finished with result:') ||
              block.includes('exited') ||
              oneShotTimerIds.has(shortSender)
            ) {
              task.status = 'completed';
              if (entry.created_at) task.completedAt = entry.created_at;
            }
          }
        }
        if (isTaskSender) continue;

        const body = extractSystemMessageBody(block);
        if (!body) continue;
        if (UUID_SENDER_RE.test(sender)) {
          acc.internalEvents.push({
            stepIndex: entry.step_index ?? 0,
            kind: 'agent_message',
            userTurnIndex: turnIndex,
            ...turnStartField,
            createdAt: entry.created_at,
            sender,
            content: body,
            ...(isTruncated ? { truncated: true } : {}),
          });
        } else if (sender === 'system') {
          const idleMatch = body.match(SUBAGENT_IDLE_PREFIX_RE);
          if (idleMatch) {
            acc.internalEvents.push({
              stepIndex: entry.step_index ?? 0,
              kind: 'agent_message',
              userTurnIndex: turnIndex,
              ...turnStartField,
              createdAt: entry.created_at,
              sender: idleMatch[1],
              content: body,
              ...(isTruncated ? { truncated: true } : {}),
            });
          }
        }
      }
    }
    return;
  }

  if (entry.type !== undefined && entry.type !== 'GENERIC') return;
  if (typeof entry.exit_code === 'number') return;

  const body = stripToolTimestampHeader(content);

  const taskStartMatch = body.match(
    /^Tool is running as a background task with task id:\s*([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?)\s*(?:\r?\n|$)/,
  );
  if (taskStartMatch) {
    const fullTaskId = taskStartMatch[1].trim();
    if (!taskBelongsToSession(fullTaskId, sessionId)) return;
    const shortTaskId = normalizeTaskId(fullTaskId);
    const descMatch = body.match(/^Task Description:\s*([^\n]+)/m);
    const logMatch = body.match(/^Task logs are available at:\s*file:\/\/([^\s\n]+)/m);
    const rawDesc = descMatch?.[1]?.trim() ?? '';
    const isSchedule = /^(?:Timer|Cron):/i.test(rawDesc);
    if (/^Timer:/i.test(rawDesc)) {
      oneShotTimerIds.add(shortTaskId);
    }

    let matchedCmdMeta: { commandLine: string; summary?: string } | undefined;
    if (!isSchedule) {
      if (rawDesc) {
        for (let i = pendingCommandMeta.length - 1; i >= 0; i--) {
          const candidate = pendingCommandMeta[i];
          if (
            candidate.commandLine === rawDesc ||
            candidate.commandLine.startsWith(rawDesc) ||
            rawDesc.startsWith(candidate.commandLine.slice(0, 80))
          ) {
            matchedCmdMeta = candidate;
            pendingCommandMeta.splice(i, 1);
            break;
          }
        }
      }
      if (!matchedCmdMeta && pendingCommandMeta.length > 0) {
        matchedCmdMeta = pendingCommandMeta.pop();
      }
    }
    const commandLine = isSchedule ? undefined : matchedCmdMeta?.commandLine || rawDesc || undefined;
    const summary = matchedCmdMeta?.summary || (rawDesc ? rawDesc.slice(0, 120) : '') || shortTaskId;
    const createdAtMs = entry.created_at ? Date.parse(entry.created_at) : NaN;
    tasksMap.set(shortTaskId, {
      taskId: shortTaskId,
      summary,
      ...(commandLine ? { commandLine } : {}),
      status: 'running',
      createdAt: entry.created_at,
      ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
      isSchedule,
      logPath: logMatch?.[1] ?? join(brainDir, '.system_generated', 'tasks', `${shortTaskId}.log`),
    });
    return;
  }

  const cancelMatch = body.match(/^Task\s+"([A-Za-z0-9_/-]+)"\s+cancel+ed/i);
  if (cancelMatch) {
    if (taskBelongsToSession(cancelMatch[1], sessionId)) {
      const task = tasksMap.get(normalizeTaskId(cancelMatch[1]));
      if (task) {
        task.status = 'cancelled';
        if (entry.created_at && !task.completedAt) task.completedAt = entry.created_at;
      }
    }
    return;
  }

  const notRunningMatch = body.match(
    /^Task\s+"([A-Za-z0-9_/-]+)"\s+is not running\s+\(status:\s*([A-Z_]+)\)/i,
  );
  if (notRunningMatch) {
    if (taskBelongsToSession(notRunningMatch[1], sessionId)) {
      const task = tasksMap.get(normalizeTaskId(notRunningMatch[1]));
      const mapped = mapTerminalTaskStatus(notRunningMatch[2]);
      if (task && mapped) {
        task.status = mapped;
        if (entry.created_at && !task.completedAt) task.completedAt = entry.created_at;
      }
    }
    return;
  }

  const statusReportMatch = body.match(/^Task:\s*([A-Za-z0-9_/-]+)\s*\r?\nStatus:\s*([A-Z_]+)/);
  if (statusReportMatch) {
    if (taskBelongsToSession(statusReportMatch[1], sessionId)) {
      const task = tasksMap.get(normalizeTaskId(statusReportMatch[1]));
      const mapped = mapTerminalTaskStatus(statusReportMatch[2]);
      if (task && mapped) {
        task.status = mapped;
        if (entry.created_at && !task.completedAt) task.completedAt = entry.created_at;
      }
    }
    return;
  }

  if (
    /^No (?:running )?background tasks(?: are currently running)?/i.test(body) ||
    /^You have 0 background task\(s\) currently running/i.test(body)
  ) {
    for (const task of tasksMap.values()) {
      if (task.status === 'running') {
        task.status = 'completed';
        if (entry.created_at && !task.completedAt) task.completedAt = entry.created_at;
      }
    }
    return;
  }

  const taskListHeader = body.match(
    /^You have (\d+) background task\(s\) currently running:\s*\r?\n/,
  );
  if (taskListHeader) {
    const afterHeader = body.slice(taskListHeader[0].length);
    const liveList = extractLeadingJsonArray(afterHeader) as Array<{ taskId?: unknown }> | null;
    if (liveList) {
      const liveIds = new Set(
        liveList
          .map((item) => (typeof item?.taskId === 'string' ? normalizeTaskId(item.taskId) : ''))
          .filter(Boolean),
      );
      for (const task of tasksMap.values()) {
        if (task.status === 'running' && !liveIds.has(task.taskId)) {
          task.status = 'completed';
          if (entry.created_at && !task.completedAt) task.completedAt = entry.created_at;
        }
      }
    }
  }
}

async function parseTranscriptCached(sessionId: string): Promise<CachedTranscriptParse | null> {
  if (!isSafeSessionId(sessionId)) return null;
  const prev = transcriptParseInFlight.get(sessionId);
  const task = (prev ? prev.catch(() => null) : Promise.resolve()).then(() =>
    parseTranscriptCachedSerial(sessionId),
  );
  transcriptParseInFlight.set(sessionId, task);
  try {
    return await task;
  } finally {
    if (transcriptParseInFlight.get(sessionId) === task) {
      transcriptParseInFlight.delete(sessionId);
    }
  }
}

async function parseTranscriptCachedSerial(
  sessionId: string,
): Promise<CachedTranscriptParse | null> {
  const brainDir = join(getBrainRoot(), sessionId);
  const transcriptPath = join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');

  let fileStat;
  try {
    fileStat = await stat(transcriptPath);
  } catch {
    transcriptParseCache.delete(sessionId);
    return null;
  }

  const cached = transcriptParseCache.get(sessionId);
  if (
    cached &&
    cached.ino === fileStat.ino &&
    cached.mtimeMs === fileStat.mtimeMs &&
    cached.size === fileStat.size
  ) {
    cached.lastAccess = Date.now();
    return cached;
  }

  const canTail = Boolean(cached && cached.ino === fileStat.ino && fileStat.size >= cached.byteOffset);
  const startOffset = canTail ? cached!.byteOffset : 0;
  const acc = canTail ? cached!.acc : createTranscriptAccumulator();
  let nextByteOffset = startOffset;

  const bytesToRead = fileStat.size - startOffset;
  if (bytesToRead > 0) {
    // Stream large transcripts in bounded 4 MiB chunks so cold reads never allocate
    // 2-3x the entire file size in RAM while keeping exact byteOffset semantics.
    const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
    let handle;
    try {
      handle = await open(transcriptPath, 'r');
    } catch {
      return null;
    }
    try {
      let readPos = startOffset;
      let carry: Buffer = Buffer.alloc(0);
      while (readPos < fileStat.size) {
        const len = Math.min(MAX_CHUNK_BYTES, fileStat.size - readPos);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await handle.read(buf, 0, len, readPos);
        if (bytesRead <= 0) break;
        readPos += bytesRead;
        const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
        const combined = carry.length > 0 ? Buffer.concat([carry, slice]) : slice;

        const lastNlIdx = combined.lastIndexOf(0x0a);
        if (lastNlIdx >= 0) {
          const completeText = combined.subarray(0, lastNlIdx + 1).toString('utf-8');
          for (const line of completeText.split('\n')) {
            if (!line.trim()) continue;
            try {
              applyTranscriptEntry(sessionId, brainDir, JSON.parse(line) as TranscriptEntry, acc);
            } catch {
              // Ignore malformed JSONL line
            }
          }
          nextByteOffset = readPos - (combined.length - (lastNlIdx + 1));
          carry = combined.subarray(lastNlIdx + 1);
        } else {
          carry = combined;
        }
      }

      if (carry.length > 0) {
        const trailingText = carry.toString('utf-8').trim();
        if (!trailingText) {
          nextByteOffset = readPos;
        } else {
          try {
            applyTranscriptEntry(sessionId, brainDir, JSON.parse(trailingText) as TranscriptEntry, acc);
            nextByteOffset = readPos;
          } catch {
            // Partial line at EOF — defer until next read
          }
        }
      }
    } catch {
      if (canTail) {
        transcriptParseCache.delete(sessionId);
      }
      return null;
    } finally {
      await handle.close();
    }
  }

  const parsed: CachedTranscriptParse = {
    ino: fileStat.ino,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    byteOffset: nextByteOffset,
    lastAccess: Date.now(),
    acc,
    tasks: Array.from(acc.tasksMap.values()),
    usage: acc.latestUsage,
    editedFiles: Array.from(acc.editedFilesSet),
  };
  evictTranscriptCacheIfNeeded();
  transcriptParseCache.set(sessionId, parsed);
  return parsed;
}

export function resolveTaskLogPath(sessionId: string, taskId: string): string | null {
  const shortId = normalizeTaskId(taskId);
  if (!isSafeSessionId(sessionId) || !isSafeSubagentId(shortId)) return null;
  return join(getBrainRoot(), sessionId, '.system_generated', 'tasks', `${shortId}.log`);
}

export async function readTaskLogTail(
  sessionId: string,
  taskId: string,
  maxBytes = 3072,
): Promise<string | undefined> {
  const logPath = resolveTaskLogPath(sessionId, taskId);
  if (!logPath) return undefined;
  return readTail(logPath, maxBytes);
}

function isScheduleDismissed(
  sessionId: string,
  taskId: string,
  authorityDismissed?: ReadonlySet<string>,
): boolean {
  const key = `${sessionId}:${taskId}`;
  return authorityDismissed !== undefined
    ? authorityDismissed.has(key)
    : dismissedSchedules.has(key);
}

function isTrackedScheduleActive(
  task: TrackedAcpTask,
  agentStartedAtMs: number | null,
  authorityDismissed?: ReadonlySet<string>,
): boolean {
  if (!task.isSchedule) return false;
  if (isScheduleDismissed(task.sessionId, task.taskId, authorityDismissed)) return false;
  if (task.expiresAtMs !== undefined && Date.now() >= task.expiresAtMs) return false;
  if (agentStartedAtMs !== null && task.createdAtMs < agentStartedAtMs - LIFETIME_CLOCK_SKEW_MS) {
    return false;
  }
  return true;
}

function isScheduleTaskRunning(
  sessionId: string,
  task: TranscriptTaskRecord,
  agentStartedAtMs: number | null,
  authorityDismissed?: ReadonlySet<string>,
): boolean {
  if (!task.isSchedule || task.status !== 'running') return false;
  if (isScheduleDismissed(sessionId, task.taskId, authorityDismissed)) return false;
  if (agentStartedAtMs !== null) {
    if (task.createdAtMs === undefined || task.createdAtMs < agentStartedAtMs - LIFETIME_CLOCK_SKEW_MS) {
      return false;
    }
  }
  return true;
}

async function resolveAuthority(authority?: RuntimeAuthorityContext): Promise<{
  agentPid: number | null;
  agentStartedAtMs: number | null;
  liveTasks: readonly LiveAgyTask[];
  rawChildren: readonly RawChildProc[];
  procAuthoritative: boolean;
}> {
  const explicitPid = authority?.agentPid ?? null;
  if (authority?.liveTasks !== undefined) {
    const startedAtMs =
      authority.agentStartedAtMs ??
      (explicitPid ? await readProcessStartTimeMs(explicitPid) : null);
    syncDismissScope(explicitPid);
    return {
      agentPid: explicitPid,
      agentStartedAtMs: startedAtMs,
      liveTasks: authority.liveTasks,
      rawChildren: [],
      procAuthoritative: true,
    };
  }
  const { agyPids, children, procAvailable } = await scanAgyDirectChildren(explicitPid);
  const resolvedPid = explicitPid ?? agyPids.values().next().value ?? null;
  syncDismissScope(resolvedPid);
  const startedAtMs =
    authority?.agentStartedAtMs ??
    (resolvedPid ? await readProcessStartTimeMs(resolvedPid) : null);
  const liveTasks = children
    .map((c) => c.liveTask)
    .filter((t): t is LiveAgyTask => t !== null);
  return {
    agentPid: resolvedPid,
    agentStartedAtMs: startedAtMs,
    liveTasks,
    rawChildren: children,
    procAuthoritative: procAvailable && agyPids.size > 0,
  };
}

function findMatchingWindowsChildPid(
  task: TranscriptTaskRecord,
  rawChildren: readonly RawChildProc[],
  agentStartedAtMs: number | null,
): number | null {
  if (rawChildren.length === 0) return null;
  if (
    agentStartedAtMs !== null &&
    (task.createdAtMs === undefined || task.createdAtMs < agentStartedAtMs - LIFETIME_CLOCK_SKEW_MS)
  ) {
    return null;
  }
  const targetCmd = (task.commandLine || task.summary || '').trim();
  if (!targetCmd) return null;
  let best: { pid: number; score: number } | null = null;
  for (const child of rawChildren) {
    if (child.liveTask) continue;
    const score = matchesTaskCommand(child.cmdText, targetCmd);
    if (score >= 65 && (!best || score > best.score)) {
      best = { pid: child.stat.pid, score };
    }
  }
  return best?.pid ?? null;
}

export async function inspectSessionRuntime(
  sessionId: string,
  activePrompt = false,
  authority?: RuntimeAuthorityContext,
): Promise<SessionRuntimeInfo> {
  if (!isSafeSessionId(sessionId)) {
    return { subagents: [], tasks: [], activePrompt };
  }

  const [auth, parsed] = await Promise.all([
    resolveAuthority(authority),
    parseTranscriptCached(sessionId),
  ]);

  const liveTaskSessions = new Set<string>();
  const liveBgByTaskId = new Map<string, LiveAgyTask>();
  for (const lt of auth.liveTasks) {
    liveTaskSessions.add(lt.sessionId);
    if (lt.sessionId !== sessionId) continue;
    if (lt.hasTaskLog || parsed?.acc.tasksMap.has(lt.taskId)) {
      liveBgByTaskId.set(lt.taskId, lt);
    }
  }

  const subagents = await inspectSessionSubagents(
    sessionId,
    liveTaskSessions,
    auth.agentStartedAtMs,
    auth.agentPid,
    authority?.activePromptIds,
    authority?.dismissedSubagents,
  );

  // Merge live kernel tasks (authoritative for running shell tasks) with historical transcript tasks.
  const mergedTasks = new Map<string, SessionBackgroundTaskInfo>();

  for (const lt of liveBgByTaskId.values()) {
    const hist = parsed?.acc.tasksMap.get(lt.taskId);
    mergedTasks.set(lt.taskId, {
      taskId: lt.taskId,
      ...(lt.toolCallId ? { toolCallId: lt.toolCallId } : {}),
      summary: hist?.summary || lt.summary,
      ...(lt.commandLine || hist?.commandLine
        ? { commandLine: lt.commandLine || hist?.commandLine }
        : {}),
      status: 'running',
      createdAt: hist?.createdAt || lt.startedAt,
      logPath: lt.logPath || hist?.logPath,
      pid: lt.pid,
    });
  }

  // Merge in-memory ACP tracked schedules & background tasks (immediately visible
  // before `transcript.jsonl` flushes, and authoritative for in-process timers/Windows).
  for (const tt of authority?.trackedTasks ?? []) {
    if (tt.sessionId !== sessionId || mergedTasks.has(tt.taskId)) continue;
    if (tt.isSchedule) {
      if (!isTrackedScheduleActive(tt, auth.agentStartedAtMs, authority?.dismissedSchedules)) continue;
      mergedTasks.set(tt.taskId, {
        taskId: tt.taskId,
        ...(tt.toolCallId ? { toolCallId: tt.toolCallId } : {}),
        summary: tt.summary,
        status: 'running',
        createdAt: new Date(tt.createdAtMs).toISOString(),
        ...(tt.logPath ? { logPath: tt.logPath } : {}),
      });
    } else if (process.platform === 'win32' && auth.procAuthoritative) {
      const winPid = findMatchingWindowsChildPid(
        {
          taskId: tt.taskId,
          summary: tt.summary,
          commandLine: tt.commandLine,
          status: 'running',
          isSchedule: false,
          createdAtMs: tt.createdAtMs,
        },
        auth.rawChildren,
        auth.agentStartedAtMs,
      );
      if (winPid !== null) {
        mergedTasks.set(tt.taskId, {
          taskId: tt.taskId,
          ...(tt.toolCallId ? { toolCallId: tt.toolCallId } : {}),
          summary: tt.summary,
          ...(tt.commandLine ? { commandLine: tt.commandLine } : {}),
          status: 'running',
          createdAt: new Date(tt.createdAtMs).toISOString(),
          ...(tt.logPath ? { logPath: tt.logPath } : {}),
          pid: winPid,
        });
      }
    }
  }

  if (parsed) {
    for (const t of parsed.tasks) {
      if (mergedTasks.has(t.taskId)) continue;
      let status = t.status;
      if (t.isSchedule) {
        if (
          status === 'running' &&
          !isScheduleTaskRunning(sessionId, t, auth.agentStartedAtMs, authority?.dismissedSchedules)
        ) {
          status = isScheduleDismissed(sessionId, t.taskId, authority?.dismissedSchedules)
            ? 'cancelled'
            : 'completed';
        }
      } else if (status === 'running') {
        // When OS process inspection is authoritative, any shell task whose OS process is
        // no longer alive under `agy acp` has finished — never stays stuck as a zombie.
        if (auth.procAuthoritative) {
          const winMatchedPid =
            process.platform === 'win32'
              ? findMatchingWindowsChildPid(t, auth.rawChildren, auth.agentStartedAtMs)
              : null;
          if (winMatchedPid !== null) {
            mergedTasks.set(t.taskId, {
              taskId: t.taskId,
              summary: t.summary,
              ...(t.commandLine ? { commandLine: t.commandLine } : {}),
              status: 'running',
              ...(t.createdAt ? { createdAt: t.createdAt } : {}),
              ...(t.logPath ? { logPath: t.logPath } : {}),
              pid: winMatchedPid,
            });
            continue;
          }
          status = 'completed';
        } else if (
          auth.agentStartedAtMs !== null &&
          (t.createdAtMs === undefined || t.createdAtMs < auth.agentStartedAtMs - LIFETIME_CLOCK_SKEW_MS)
        ) {
          status = 'completed';
        }
      }
      mergedTasks.set(t.taskId, {
        taskId: t.taskId,
        summary: t.summary,
        ...(t.commandLine ? { commandLine: t.commandLine } : {}),
        status,
        ...(t.createdAt ? { createdAt: t.createdAt } : {}),
        ...(t.completedAt ? { completedAt: t.completedAt } : {}),
        ...(t.logPath ? { logPath: t.logPath } : {}),
      });
    }
  }

  const allTasks = Array.from(mergedTasks.values());
  const runningTasks = allTasks.filter((t) => t.status === 'running').reverse();
  const recentFinished = allTasks.filter((t) => t.status !== 'running').slice(-8).reverse();
  const visibleTasks = [...runningTasks, ...recentFinished];

  const tasksWithTails = await Promise.all(
    visibleTasks.map(async (t) => ({
      ...t,
      tail: t.logPath ? await readTail(t.logPath) : undefined,
    })),
  );

  return {
    subagents,
    tasks: tasksWithTails,
    ...(parsed?.usage ? { usage: parsed.usage } : {}),
    ...(parsed && parsed.editedFiles.length > 0 ? { editedFiles: parsed.editedFiles } : {}),
    activePrompt,
  };
}

/**
 * Inspect live activity across sessions using OS `/proc` + in-memory prompt/permission sets
 * + `agentStartedAtMs` lifetime boundary, avoiding full transcript scans of idle sessions.
 */
export async function inspectSessionsActivity(
  sessionIds: string[],
  activePromptIds: ReadonlySet<string>,
  pendingPermissionIds?: ReadonlySet<string>,
  authority?: RuntimeAuthorityContext,
): Promise<Record<string, SessionActivitySummary>> {
  const auth = await resolveAuthority(authority);
  const filterSet =
    sessionIds.length > 0 ? new Set(sessionIds.filter(isSafeSessionId)) : null;

  const liveTaskSessions = new Set<string>();
  const runningBgTasksBySession = new Map<string, number>();
  for (const lt of auth.liveTasks) {
    liveTaskSessions.add(lt.sessionId);
    if (lt.hasTaskLog) {
      runningBgTasksBySession.set(
        lt.sessionId,
        (runningBgTasksBySession.get(lt.sessionId) ?? 0) + 1,
      );
    }
  }

  // Only sessions that can possibly have live activity need inspection:
  // active prompts, pending permissions, sessions owning live OS children,
  // sessions with in-memory tracked ACP tasks/schedules, and sessions touched
  // since `agy acp` started. Never scans `transcript.jsonl`.
  const candidates = new Set<string>();
  for (const sid of activePromptIds) if (isSafeSessionId(sid)) candidates.add(sid);
  if (pendingPermissionIds) {
    for (const sid of pendingPermissionIds) if (isSafeSessionId(sid)) candidates.add(sid);
  }
  for (const lt of auth.liveTasks) {
    candidates.add(lt.sessionId);
    if (lt.rootSessionId && isSafeSessionId(lt.rootSessionId)) {
      candidates.add(lt.rootSessionId);
    }
  }
  const trackedBySession = new Map<string, TrackedAcpTask[]>();
  for (const tt of authority?.trackedTasks ?? []) {
    if (!isSafeSessionId(tt.sessionId)) continue;
    candidates.add(tt.sessionId);
    let list = trackedBySession.get(tt.sessionId);
    if (!list) {
      list = [];
      trackedBySession.set(tt.sessionId, list);
    }
    list.push(tt);
  }
  if (authority?.touchedSessionIds) {
    for (const sid of authority.touchedSessionIds) {
      if (isSafeSessionId(sid)) candidates.add(sid);
    }
  } else if (filterSet && auth.agentStartedAtMs !== null) {
    // Fallback when caller does not supply `touchedSessionIds`: cheap stat-only
    // check on `.system_generated/subagents` dir (never reads `transcript.jsonl`).
    const cutoff = auth.agentStartedAtMs - LIFETIME_CLOCK_SKEW_MS;
    const ids = Array.from(filterSet).slice(0, 500);
    await Promise.all(
      ids.map(async (sid) => {
        if (candidates.has(sid)) return;
        try {
          const subStat = await stat(join(getBrainRoot(), sid, '.system_generated', 'subagents'));
          if (subStat.mtimeMs >= cutoff) {
            candidates.add(sid);
          }
        } catch {
          // Ignore missing/unreadable subagents dir
        }
      }),
    );
  }

  const result: Record<string, SessionActivitySummary> = {};
  const targetIds = Array.from(candidates).filter((sid) => !filterSet || filterSet.has(sid));

  await Promise.all(
    targetIds.map(async (sid) => {
      let runningTasks = runningBgTasksBySession.get(sid) ?? 0;

      // Count in-memory tracked ACP schedules (Timer/Cron) and Windows child tasks
      // without ever polling `transcript.jsonl`.
      const tracked = trackedBySession.get(sid);
      if (tracked) {
        for (const t of tracked) {
          if (
            t.isSchedule &&
            isTrackedScheduleActive(t, auth.agentStartedAtMs, authority?.dismissedSchedules)
          ) {
            runningTasks += 1;
            authority?.aliveTrackedTaskKeys?.add(`${sid}:${t.taskId}`);
          } else if (
            process.platform === 'win32' &&
            !t.isSchedule &&
            auth.procAuthoritative &&
            findMatchingWindowsChildPid(
              {
                taskId: t.taskId,
                summary: t.summary,
                commandLine: t.commandLine,
                status: 'running',
                isSchedule: false,
                createdAtMs: t.createdAtMs,
              },
              auth.rawChildren,
              auth.agentStartedAtMs,
            ) !== null
          ) {
            runningTasks += 1;
            authority?.aliveTrackedTaskKeys?.add(`${sid}:${t.taskId}`);
          }
        }
      }

      const subagents = await inspectSessionSubagents(
        sid,
        liveTaskSessions,
        auth.agentStartedAtMs,
        auth.agentPid,
        activePromptIds,
        authority?.dismissedSubagents,
      );
      const runningSubagents = subagents.filter((s) => s.status === 'running').length;
      const activePrompt = activePromptIds.has(sid);
      const pendingPermission = pendingPermissionIds?.has(sid) ?? false;

      if (runningTasks > 0 || runningSubagents > 0 || activePrompt || pendingPermission) {
        result[sid] = {
          runningTasks,
          runningSubagents,
          activePrompt,
          ...(pendingPermission ? { pendingPermission: true } : {}),
        };
      }
    }),
  );

  return result;
}

function normalizeCmd(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function matchesTaskCommand(procCmd: string, targetCmd: string): number {
  const a = procCmd.trim();
  const b = targetCmd.trim();
  if (!a || !b) return 0;
  if (a === b) return 100;
  const na = normalizeCmd(a);
  const nb = normalizeCmd(b);
  if (na === nb) return 90;
  if (nb.length >= 12 && na.startsWith(nb)) return 80;
  if (na.length >= 12 && nb.startsWith(na)) return 75;
  if (nb.length >= 16 && na.includes(nb)) return 65;
  return 0;
}

/**
 * On Windows, WMI `Win32_Process` does not expose per-session env vars cleanly.
 * Allow killing a direct child of `agy acp` only when:
 * 1. `targetCommand` strongly matches (`score >= 65`) exactly ONE eligible child; and
 * 2. No other session's active non-schedule tracked task also strongly matches that child.
 */
export function selectWindowsKillTarget<T extends { cmdText: string; liveTask: LiveAgyTask | null }>(
  sessionId: string,
  targetCommand: string,
  eligible: readonly T[],
  trackedTasks?: readonly TrackedAcpTask[],
): { target?: T; ambiguous: boolean } {
  const trimmed = targetCommand.trim();
  if (!trimmed) return { ambiguous: eligible.length > 0 };
  const matches: Array<{ child: T; score: number }> = [];
  for (const c of eligible) {
    const score = matchesTaskCommand(c.liveTask?.commandLine || c.cmdText, trimmed);
    if (score >= 65) matches.push({ child: c, score });
  }
  if (matches.length === 0) {
    return { ambiguous: false };
  }
  if (matches.length > 1) {
    return { ambiguous: true };
  }
  const candidate = matches[0].child;
  if (trackedTasks && trackedTasks.length > 0) {
    for (const t of trackedTasks) {
      if (t.sessionId === sessionId || t.isSchedule) continue;
      const otherCmd = (t.commandLine || t.summary || '').trim();
      if (otherCmd && matchesTaskCommand(candidate.cmdText, otherCmd) >= 65) {
        return { ambiguous: true };
      }
    }
  }
  return { target: candidate, ambiguous: false };
}

/**
 * Safely terminate a running background or foreground `run_command` task directly by
 * matching `(sessionId, taskId | toolCallId)` from `/proc/<pid>/environ` on Linux,
 * or by unambiguous unique command match among direct `agy acp` children on Windows.
 */
export async function killSessionTask(
  sessionId: string,
  taskId: string,
  options?: {
    commandLine?: string;
    preferredAgentPid?: number | null;
    trackedTasks?: readonly TrackedAcpTask[];
  },
): Promise<KillTaskResult> {
  if (!isSafeSessionId(sessionId)) {
    return { ok: false, killedPids: [], message: 'Invalid sessionId' };
  }

  const shortId = normalizeTaskId(taskId);
  const [{ agyPids, children, procAvailable }, parsed] = await Promise.all([
    scanAgyDirectChildren(options?.preferredAgentPid),
    parseTranscriptCached(sessionId),
  ]);
  const resolvedPid = options?.preferredAgentPid ?? agyPids.values().next().value ?? null;
  syncDismissScope(resolvedPid);

  const taskInfo = parsed?.tasks.find((t) => t.taskId === shortId || t.taskId === taskId);
  const trackedTaskInfo = options?.trackedTasks?.find(
    (t) =>
      t.sessionId === sessionId &&
      (t.taskId === shortId || t.taskId === taskId || t.toolCallId === taskId),
  );
  if (taskInfo?.isSchedule || trackedTaskInfo?.isSchedule) {
    const resolvedScheduleId = taskInfo?.taskId ?? trackedTaskInfo?.taskId ?? shortId;
    dismissedSchedules.add(`${sessionId}:${resolvedScheduleId}`);
    return {
      ok: true,
      taskId: resolvedScheduleId,
      killedPids: [],
      status: 'cancelled',
      alreadyExited: true,
      isSchedule: true,
      message: 'Dismissed schedule task from active list (in-process schedule has no OS child PID)',
    };
  }

  if (!procAvailable) {
    return {
      ok: false,
      killedPids: [],
      message: 'Unable to inspect active child processes',
    };
  }

  const protectedPids = new Set<number>([1, process.pid, process.ppid, ...agyPids]);
  const eligible = children.filter((c) => !protectedPids.has(c.stat.pid));

  // 1. Exact authoritative match via ANTIGRAVITY_CONVERSATION_ID + stepIndex / toolCallId
  let target: RawChildProc | undefined = eligible.find(
    (c) =>
      c.liveTask &&
      c.liveTask.sessionId === sessionId &&
      (c.liveTask.taskId === shortId ||
        c.liveTask.taskId === taskId ||
        (c.liveTask.toolCallId !== undefined && c.liveTask.toolCallId === taskId)),
  );

  // 2. Session-scoped commandLine fallback when taskId was synthesized (e.g. inline-command).
  // On Linux, require verified OS-level session ownership (`c.liveTask?.sessionId === sessionId`).
  // On Windows, allow termination only when `targetCommand` uniquely matches one direct child
  // of `agy acp` with no conflicting sibling session task.
  const targetCommand = (
    options?.commandLine ||
    taskInfo?.commandLine ||
    taskInfo?.summary ||
    trackedTaskInfo?.commandLine ||
    trackedTaskInfo?.summary ||
    ''
  ).trim();
  let windowsAmbiguous = false;
  if (!target && process.platform === 'win32') {
    const winSel = selectWindowsKillTarget(sessionId, targetCommand, eligible, options?.trackedTasks);
    target = winSel.target;
    windowsAmbiguous = winSel.ambiguous;
  } else if (!target && targetCommand) {
    const scored: Array<{ child: RawChildProc; score: number }> = [];
    for (const c of eligible) {
      if (!c.liveTask || c.liveTask.sessionId !== sessionId) continue;
      const candidateCmd = c.liveTask.commandLine || c.cmdText;
      const score = matchesTaskCommand(candidateCmd, targetCommand);
      if (score > 0) scored.push({ child: c, score });
    }
    scored.sort((a, b) => b.score - a.score || b.child.stat.pid - a.child.stat.pid);
    target = scored[0]?.child;
  }

  const resolvedTaskId =
    target?.liveTask?.taskId ?? trackedTaskInfo?.taskId ?? taskInfo?.taskId ?? (shortId !== 'inline-command' ? shortId : undefined);

  if (!target) {
    if (process.platform === 'win32' && windowsAmbiguous) {
      return {
        ok: false,
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
        killedPids: [],
        message: 'Ambiguous Windows child process match; refusing to kill',
      };
    }
    return {
      ok: true,
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      killedPids: [],
      status: 'completed',
      alreadyExited: true,
      message: 'Process not found (already exited); session state updated',
    };
  }

  const killedPids: number[] = [];
  const { pid, pgid } = target.stat;
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
    });
    if (res.status === 0) {
      killedPids.push(pid);
    } else if (isProcessAlive(pid)) {
      return {
        ok: false,
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
        killedPids: [],
        message: `Failed to terminate task process ${pid}`,
      };
    }
    return {
      ok: true,
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      killedPids,
      status: killedPids.length > 0 ? 'cancelled' : 'completed',
      alreadyExited: killedPids.length === 0,
      message:
        killedPids.length > 0
          ? `Terminated task process tree: ${killedPids.join(', ')}`
          : 'Task process had already exited; session state updated',
    };
  }
  const usePgid = pgid === pid && pgid > 1 && !protectedPids.has(pgid);
  try {
    process.kill(usePgid ? -pgid : pid, 'SIGTERM');
    killedPids.push(pid);
  } catch {
    // Exited before SIGTERM landed
  }

  if (killedPids.length === 0) {
    return {
      ok: true,
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      killedPids: [],
      status: 'completed',
      alreadyExited: true,
      message: 'Task process had already exited; session state updated',
    };
  }

  for (let i = 0; i < 8; i++) {
    if (!isProcessAlive(pid)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (isProcessAlive(pid)) {
    try {
      process.kill(usePgid ? -pgid : pid, 'SIGKILL');
    } catch {
      // Already exited
    }
  }

  return {
    ok: true,
    ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
    killedPids,
    status: 'cancelled',
    alreadyExited: false,
    message: `Killed task process group: ${killedPids.join(', ')}`,
  };
}

export async function listSessionArtifacts(sessionId: string): Promise<SessionArtifactItem[]> {
  if (!isSafeSessionId(sessionId)) return [];
  const brainDir = join(getBrainRoot(), sessionId);
  const items: SessionArtifactItem[] = [];
  const seen = new Set<string>();

  async function scanDir(dir: string, kind: 'artifact' | 'scratch', depth = 0): Promise<void> {
    if (depth > 2) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.system_generated') continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDir(fullPath, entry.name === 'scratch' ? 'scratch' : kind, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.metadata.json') || entry.name.endsWith('.resolved')) continue;
      const ext = extname(entry.name).toLowerCase();
      if (ext === '.pb' || ext === '.tmp') continue;
      try {
        const s = await stat(fullPath);
        seen.add(fullPath);
        items.push({
          path: fullPath,
          name: entry.name,
          relPath: relative(brainDir, fullPath),
          kind,
          size: s.size,
          modifiedAt: s.mtime.toISOString(),
        });
      } catch {
        // Ignore transient stat failure
      }
    }
  }

  await scanDir(brainDir, 'artifact', 0);

  const parsed = await parseTranscriptCached(sessionId);
  if (parsed?.editedFiles.length) {
    for (const filePath of parsed.editedFiles) {
      if (seen.has(filePath)) continue;
      seen.add(filePath);
      try {
        const s = await stat(filePath);
        if (!s.isFile()) continue;
        items.push({
          path: filePath,
          name: basename(filePath),
          relPath: filePath,
          kind: 'edited_file',
          size: s.size,
          modifiedAt: s.mtime.toISOString(),
        });
      } catch {
        // File may have been deleted or moved
      }
    }
  }

  items.sort((a, b) => {
    const order = { artifact: 0, edited_file: 1, scratch: 2 };
    if (order[a.kind] !== order[b.kind]) return order[a.kind] - order[b.kind];
    return (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? '');
  });

  return items;
}

function extractSearchableTextFromLine(line: string): string {
  try {
    const parsed = JSON.parse(line) as TranscriptEntry & { message?: unknown; output?: unknown };
    const chunks: string[] = [];
    if (typeof parsed.content === 'string' && parsed.content) chunks.push(parsed.content);
    if (typeof parsed.message === 'string' && parsed.message) chunks.push(parsed.message);
    if (typeof parsed.output === 'string' && parsed.output) chunks.push(parsed.output);
    if (Array.isArray(parsed.tool_calls)) {
      for (const tc of parsed.tool_calls) {
        if (typeof tc.name === 'string' && tc.name) chunks.push(tc.name);
        const args = tc.args ?? tc.arguments;
        if (args && typeof args === 'object') {
          for (const val of Object.values(args)) {
            if (typeof val === 'string' && val) chunks.push(val);
          }
        }
      }
    }
    return chunks.join('\n');
  } catch {
    return line;
  }
}

export async function searchSessionsTranscripts(
  query: string,
  sessionIds: string[],
  limit = 20,
): Promise<SessionSearchHit[]> {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const safeIds = Array.from(new Set(sessionIds.filter(isSafeSessionId))).slice(0, 80);
  const hits: SessionSearchHit[] = [];

  const MAX_FULL_READ_BYTES = 4 * 1024 * 1024;
  const MAX_STREAM_SEARCH_BYTES = 64 * 1024 * 1024;
  const CONCURRENCY = 5;
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < safeIds.length) {
      const sid = safeIds[nextIdx++];
      const transcriptPath = join(getBrainRoot(), sid, '.system_generated', 'logs', 'transcript.jsonl');
      let fileSize = 0;
      try {
        const info = await stat(transcriptPath);
        if (!info.isFile() || info.size === 0 || info.size > MAX_STREAM_SEARCH_BYTES) continue;
        fileSize = info.size;
      } catch {
        continue;
      }

      const canRawPrecheck = !/["\\\n\r\t]/.test(q);
      let count = 0;
      let firstSnippet = '';

      const scanLine = (line: string): boolean => {
        if (!line.trim()) return false;
        if (canRawPrecheck && !line.toLowerCase().includes(q)) return false;
        const text = extractSearchableTextFromLine(line);
        if (!text) return false;
        const textLower = text.toLowerCase();
        let idx = textLower.indexOf(q);
        while (idx !== -1 && count < 50) {
          count++;
          if (!firstSnippet) {
            const s = Math.max(0, idx - 40);
            firstSnippet = text.slice(s, s + 140).replace(/\s+/g, ' ').trim();
          }
          idx = textLower.indexOf(q, idx + q.length);
        }
        return count >= 50;
      };

      if (fileSize <= MAX_FULL_READ_BYTES) {
        let raw: string;
        try {
          raw = await readFile(transcriptPath, 'utf-8');
        } catch {
          continue;
        }
        if (canRawPrecheck && !raw.toLowerCase().includes(q)) continue;
        for (const line of raw.split('\n')) {
          if (scanLine(line)) break;
        }
      } else {
        const stream = createReadStream(transcriptPath, { encoding: 'utf-8' });
        const rl = createInterface({ input: stream, crlfDelay: Infinity });
        try {
          for await (const line of rl) {
            if (scanLine(line)) break;
          }
        } catch {
          // Ignore stream read errors
        } finally {
          rl.close();
          stream.destroy();
        }
      }

      if (count > 0) {
        hits.push({ sessionId: sid, snippet: firstSnippet, matchCount: count });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, safeIds.length) }, () => worker()));
  hits.sort((a, b) => b.matchCount - a.matchCount);
  return hits.slice(0, limit);
}

async function readRuleFileIfExists(filePath: string): Promise<{ real: string; content: string } | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return null;
    const real = await realpath(filePath);
    const raw = await readFile(real, 'utf-8');
    const content =
      raw.length > MAX_RULE_FILE_BYTES ? `${raw.slice(0, MAX_RULE_FILE_BYTES)}\n\n…[truncated]` : raw;
    return { real, content };
  } catch {
    return null;
  }
}

async function readActiveRules(cwd?: string): Promise<ActiveRuleFileInfo[]> {
  const rules: ActiveRuleFileInfo[] = [];
  const seen = new Set<string>();
  const configRoot = join(homedir(), '.gemini', 'config');

  let pluginToggles: Record<string, { enabled?: boolean }> = {};
  try {
    const cfg = JSON.parse(await readFile(join(configRoot, 'config.json'), 'utf-8')) as {
      plugins?: Record<string, { enabled?: boolean }>;
    };
    if (cfg?.plugins && typeof cfg.plugins === 'object') {
      pluginToggles = cfg.plugins;
    }
  } catch {
    // config.json is optional
  }

  try {
    const pluginDirs = await readdir(join(configRoot, 'plugins'), { withFileTypes: true });
    for (const dirent of pluginDirs) {
      if (!dirent.isDirectory()) continue;
      const dirName = dirent.name;
      const pluginDir = join(configRoot, 'plugins', dirName);
      let defaultDisabled = false;
      try {
        const manifest = JSON.parse(await readFile(join(pluginDir, 'plugin.json'), 'utf-8')) as {
          disabled?: boolean;
        };
        defaultDisabled = manifest.disabled === true;
      } catch {
        continue;
      }
      const toggle = pluginToggles[dirName]?.enabled;
      if (toggle === false || (toggle === undefined && defaultDisabled)) continue;

      for (const fileName of ['AGENTS.md', 'GEMINI.md']) {
        const filePath = join(pluginDir, 'rules', fileName);
        const loaded = await readRuleFileIfExists(filePath);
        if (loaded && !seen.has(loaded.real)) {
          seen.add(loaded.real);
          rules.push({
            path: filePath,
            label: `${dirName}/${fileName}`,
            scope: 'global',
            content: loaded.content,
          });
        }
      }
    }
  } catch {
    // No global plugins directory
  }

  if (cwd && isAbsolute(cwd)) {
    const dirs: string[] = [];
    let cur = cwd;
    for (let depth = 0; depth < 16; depth++) {
      dirs.push(cur);
      try {
        await stat(join(cur, '.git'));
        break;
      } catch {
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    for (const dir of dirs.reverse()) {
      for (const fileName of ['AGENTS.md', 'GEMINI.md', 'CLAUDE.md']) {
        const filePath = join(dir, fileName);
        const loaded = await readRuleFileIfExists(filePath);
        if (loaded && !seen.has(loaded.real)) {
          seen.add(loaded.real);
          rules.push({
            path: filePath,
            label: `${basename(dir) || '/'}/${fileName}`,
            scope: 'workspace',
            content: loaded.content,
          });
        }
      }
    }
  }

  return rules;
}

async function loadSubagentRoleMap(sessionId: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const { descriptors } = await loadCachedSubagentDescriptors(sessionId);
  for (const desc of descriptors) {
    if (desc.childId && desc.role) {
      map.set(desc.childId, desc.role);
    }
  }
  return map;
}

export async function inspectSessionInternalEvents(
  sessionId: string,
  cwd?: string,
): Promise<SessionInternalEventsResponse> {
  const [parsed, rules, roleMap, systemPromptAppend] = await Promise.all([
    parseTranscriptCached(sessionId),
    readActiveRules(cwd),
    loadSubagentRoleMap(sessionId),
    readSessionSystemPromptAppend(sessionId),
  ]);
  if (!parsed) {
    return { events: [], rules, systemPromptAppend };
  }
  const events = parsed.acc.internalEvents.map((ev) => {
    if (ev.kind === 'agent_message' && ev.sender && !ev.senderLabel) {
      const role = roleMap.get(ev.sender);
      if (role) return { ...ev, senderLabel: role };
    }
    return ev;
  });
  return { events, rules, systemPromptAppend };
}

export async function readSessionInternalEventFullContent(
  sessionId: string,
  stepIndex: number,
): Promise<string | null> {
  if (!isSafeSessionId(sessionId) || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return null;
  }
  const logsDir = join(getBrainRoot(), sessionId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');

  let targetPath = fullPath;
  try {
    await stat(fullPath);
  } catch {
    try {
      await stat(compactPath);
      targetPath = compactPath;
    } catch {
      return null;
    }
  }

  const needle = `"step_index":${stepIndex}`;
  const needleSpaced = `"step_index": ${stepIndex}`;
  const stream = createReadStream(targetPath, { encoding: 'utf-8' });
  const rl = createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  try {
    for await (const line of rl) {
      if (!line.includes(needle) && !line.includes(needleSpaced)) continue;
      try {
        const entry = JSON.parse(line) as TranscriptEntry;
        if (entry.step_index !== stepIndex) continue;
        const raw = typeof entry.content === 'string' ? entry.content : '';
        const text =
          entry.type === 'SYSTEM_MESSAGE' || entry.source === 'SYSTEM'
            ? extractSystemMessageBody(raw)
            : raw.trim();
        return text.length > MAX_FULL_EVENT_CHARS
          ? `${text.slice(0, MAX_FULL_EVENT_CHARS)}\n\n…[truncated at 128 KB]`
          : text;
      } catch {
        // Ignore malformed line
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return null;
}
