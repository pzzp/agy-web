import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';
import { getAgyWebConfigDir, normalizeWorkspacePath } from './agyWebConfig.js';
import { getBrainRoot } from './sessionInspector.js';

export interface QuickChatSegment {
  sessionId: string;
  createdAt: string;
  clearedAt?: string;
  /** Single-line preview extracted from the first user prompt in this segment. */
  summary?: string;
  /** Number of explicit user turns recorded in this segment. */
  turnCount?: number;
}

export interface QuickChatState {
  version: 1;
  cwd: string;
  /** Authoritative index file path on disk (returned by API, not stored inside the JSON file). */
  indexFilePath?: string;
  segments: QuickChatSegment[];
}

const MAX_SUMMARY_CHARS = 80;

export function getQuickChatWorkspaceDir(): string {
  const override = process.env.AGY_WEB_QUICK_CHAT_DIR?.trim();
  const raw = override || join(getAgyWebConfigDir(), 'quick-chat');
  return normalizeWorkspacePath(raw) || raw;
}

export function getQuickChatFilePath(): string {
  const override = process.env.AGY_WEB_QUICK_CHAT_FILE?.trim();
  return override || join(getAgyWebConfigDir(), 'quick-chat.json');
}

async function ensureQuickChatWorkspaceDir(): Promise<string> {
  const dir = getQuickChatWorkspaceDir();
  await mkdir(dir, { recursive: true });
  return dir;
}

function normalizeSummaryText(raw: string): string {
  const openTag = '<USER_REQUEST>';
  const closeTag = '</USER_REQUEST>';
  let text = raw;
  const startIdx = text.indexOf(openTag);
  if (startIdx >= 0) {
    text = text.slice(startIdx + openTag.length);
    const endIdx = text.indexOf(closeTag);
    if (endIdx >= 0) {
      text = text.slice(0, endIdx);
    }
  } else {
    const metaIdx = text.indexOf('<ADDITIONAL_METADATA>');
    if (metaIdx >= 0) {
      text = text.slice(0, metaIdx);
    }
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > MAX_SUMMARY_CHARS
    ? `${normalized.slice(0, MAX_SUMMARY_CHARS - 1)}…`
    : normalized;
}

/**
 * Deterministically extract the first user prompt preview and explicit user
 * turn count from a segment's compact `transcript.jsonl` on disk.
 */
async function extractSegmentTranscriptMeta(
  sessionId: string,
): Promise<{ summary?: string; turnCount?: number }> {
  const transcriptPath = join(
    getBrainRoot(),
    sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  let turnCount = 0;
  let summary = '';
  try {
    const stream = createReadStream(transcriptPath, { encoding: 'utf-8' });
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (!line || !line.includes('"USER_INPUT"')) continue;
        let parsed: { type?: unknown; source?: unknown; content?: unknown };
        try {
          parsed = JSON.parse(line) as { type?: unknown; source?: unknown; content?: unknown };
        } catch {
          continue;
        }
        if (parsed.type !== 'USER_INPUT') continue;
        if (typeof parsed.source === 'string' && parsed.source !== 'USER_EXPLICIT') continue;
        turnCount += 1;
        if (!summary && typeof parsed.content === 'string') {
          summary = normalizeSummaryText(parsed.content);
        }
      }
    } finally {
      rl.close();
      stream.destroy();
    }
  } catch {
    return {};
  }
  return {
    ...(summary ? { summary } : {}),
    ...(turnCount > 0 ? { turnCount } : {}),
  };
}

async function enrichSealedSegments(
  segments: QuickChatSegment[],
): Promise<{ segments: QuickChatSegment[]; changed: boolean }> {
  const targets: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.clearedAt && (!seg.summary || seg.turnCount === undefined)) {
      targets.push(i);
    }
  }
  if (targets.length === 0) {
    return { segments, changed: false };
  }

  const extracted = await Promise.all(
    targets.map((idx) => extractSegmentTranscriptMeta(segments[idx].sessionId)),
  );
  let changed = false;
  const next = [...segments];
  for (let k = 0; k < targets.length; k++) {
    const idx = targets[k];
    const meta = extracted[k];
    const cur = next[idx];
    const nextSummary = cur.summary ?? meta.summary;
    const nextTurnCount = cur.turnCount ?? meta.turnCount;
    if (nextSummary !== cur.summary || nextTurnCount !== cur.turnCount) {
      changed = true;
      next[idx] = {
        ...cur,
        ...(nextSummary ? { summary: nextSummary } : {}),
        ...(nextTurnCount !== undefined ? { turnCount: nextTurnCount } : {}),
      };
    }
  }
  return { segments: next, changed };
}

function sanitizeSegments(raw: unknown): QuickChatSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: QuickChatSegment[] = [];
  const seen = new Set<string>();
  const fallbackIso = new Date().toISOString();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
    if (!sessionId || sessionId.startsWith('draft:') || seen.has(sessionId)) continue;
    seen.add(sessionId);
    const createdAt =
      typeof obj.createdAt === 'string' && obj.createdAt.trim()
        ? obj.createdAt.trim()
        : fallbackIso;
    const clearedAt =
      typeof obj.clearedAt === 'string' && obj.clearedAt.trim()
        ? obj.clearedAt.trim()
        : undefined;
    const summary =
      typeof obj.summary === 'string' && obj.summary.trim()
        ? obj.summary.trim().slice(0, MAX_SUMMARY_CHARS)
        : undefined;
    const turnCount =
      typeof obj.turnCount === 'number' && Number.isInteger(obj.turnCount) && obj.turnCount > 0
        ? obj.turnCount
        : undefined;
    out.push({
      sessionId,
      createdAt,
      ...(clearedAt ? { clearedAt } : {}),
      ...(summary ? { summary } : {}),
      ...(turnCount !== undefined ? { turnCount } : {}),
    });
  }
  // Invariant: at most the last segment may remain unsealed.
  for (let i = 0; i < out.length - 1; i++) {
    if (!out[i].clearedAt) {
      out[i] = { ...out[i], clearedAt: out[i + 1].createdAt };
    }
  }
  return out;
}

async function moveCorruptFileAsideUnlocked(
  filePath: string,
  parseErr: unknown,
): Promise<void> {
  const backupPath = `${filePath}.corrupt.${Date.now()}`;
  console.warn(
    `[acp-server] corrupt quick-chat file at ${filePath}; backing up to ${backupPath}:`,
    parseErr,
  );
  try {
    await rename(filePath, backupPath);
  } catch (renameErr) {
    try {
      await copyFile(filePath, backupPath);
    } catch {
      throw parseErr instanceof Error ? parseErr : renameErr;
    }
  }
}

async function backupCorruptQuickChatFile(
  filePath: string,
  parseErr: unknown,
): Promise<QuickChatSegment[]> {
  return serializeFileWrite(filePath, async () => {
    try {
      const freshRaw = await readFile(filePath, 'utf-8');
      const freshParsed = JSON.parse(freshRaw) as unknown;
      if (freshParsed && typeof freshParsed === 'object' && !Array.isArray(freshParsed)) {
        return sanitizeSegments((freshParsed as { segments?: unknown }).segments);
      }
    } catch (recheckErr) {
      if ((recheckErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return [];
      }
    }

    await moveCorruptFileAsideUnlocked(filePath, parseErr);
    return [];
  });
}

async function readSegments(filePath: string, underLock = false): Promise<QuickChatSegment[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Expected root JSON object in quick-chat state');
    }
  } catch (err) {
    if (err instanceof SyntaxError) {
      if (underLock) {
        await moveCorruptFileAsideUnlocked(filePath, err);
        return [];
      }
      return backupCorruptQuickChatFile(filePath, err);
    }
    throw err;
  }

  return sanitizeSegments((parsed as { segments?: unknown }).segments);
}

/**
 * Load the persistent Quick Chat state, guarantee its dedicated workspace
 * directory exists on disk, and lazily backfill transcript metadata for any
 * sealed segments missing `summary` / `turnCount`.
 */
export async function loadQuickChatState(): Promise<QuickChatState> {
  const cwd = await ensureQuickChatWorkspaceDir();
  const filePath = getQuickChatFilePath();
  const initialSegments = await readSegments(filePath);
  const { segments: enriched, changed } = await enrichSealedSegments(initialSegments);
  if (!changed) {
    return { version: 1, cwd, indexFilePath: filePath, segments: enriched };
  }

  // Persist backfilled metadata under the per-file write lock without
  // clobbering any concurrent append/clear mutation.
  const persisted = await serializeFileWrite(filePath, async () => {
    const fresh = await readSegments(filePath, true);
    const { segments: merged, changed: stillChanged } = await enrichSealedSegments(fresh);
    if (stillChanged) {
      await writeJsonAtomic(filePath, { version: 1, cwd, segments: merged });
    }
    return merged;
  });
  return { version: 1, cwd, indexFilePath: filePath, segments: persisted };
}

/**
 * Record a newly materialized ACP session as the active Quick Chat segment.
 * Idempotent if `sessionId` is already present.
 */
export async function appendQuickChatSegment(sessionId: string): Promise<QuickChatState> {
  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.startsWith('draft:')) {
    throw new Error('Expected non-empty real sessionId for Quick Chat segment');
  }
  const filePath = getQuickChatFilePath();
  return serializeFileWrite(filePath, async () => {
    const cwd = await ensureQuickChatWorkspaceDir();
    const prev = await readSegments(filePath, true);
    if (prev.some((s) => s.sessionId === trimmed)) {
      return { version: 1, cwd, indexFilePath: filePath, segments: prev };
    }
    const nowIso = new Date().toISOString();
    const sealedPrev = prev.map((seg, idx) =>
      idx === prev.length - 1 && !seg.clearedAt ? { ...seg, clearedAt: nowIso } : seg,
    );
    const { segments: enrichedPrev } = await enrichSealedSegments(sealedPrev);
    const nextSegments: QuickChatSegment[] = [
      ...enrichedPrev,
      { sessionId: trimmed, createdAt: nowIso },
    ];
    await writeJsonAtomic(filePath, { version: 1, cwd, segments: nextSegments });
    return { version: 1, cwd, indexFilePath: filePath, segments: nextSegments };
  });
}

/**
 * Seal the active Quick Chat segment with `clearedAt`, capture its transcript
 * preview metadata, and keep all earlier segments scrollable.
 * Idempotent if already cleared or empty.
 */
export async function clearQuickChatContext(): Promise<QuickChatState> {
  const filePath = getQuickChatFilePath();
  return serializeFileWrite(filePath, async () => {
    const cwd = await ensureQuickChatWorkspaceDir();
    const prev = await readSegments(filePath, true);
    if (prev.length === 0 || prev[prev.length - 1].clearedAt) {
      return { version: 1, cwd, indexFilePath: filePath, segments: prev };
    }
    const nowIso = new Date().toISOString();
    const sealed = prev.map((seg, idx) =>
      idx === prev.length - 1 ? { ...seg, clearedAt: nowIso } : seg,
    );
    const { segments: enriched } = await enrichSealedSegments(sealed);
    await writeJsonAtomic(filePath, { version: 1, cwd, segments: enriched });
    return { version: 1, cwd, indexFilePath: filePath, segments: enriched };
  });
}
