import { copyFile, mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';
import { getAgyWebConfigDir, normalizeWorkspacePath } from './agyWebConfig.js';

export interface QuickChatSegment {
  sessionId: string;
  createdAt: string;
  clearedAt?: string;
}

export interface QuickChatState {
  version: 1;
  cwd: string;
  segments: QuickChatSegment[];
}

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
    out.push(clearedAt ? { sessionId, createdAt, clearedAt } : { sessionId, createdAt });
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
 * Load the persistent Quick Chat state and guarantee its dedicated workspace
 * directory exists on disk.
 */
export async function loadQuickChatState(): Promise<QuickChatState> {
  const cwd = await ensureQuickChatWorkspaceDir();
  const segments = await readSegments(getQuickChatFilePath());
  return { version: 1, cwd, segments };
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
      return { version: 1, cwd, segments: prev };
    }
    const nowIso = new Date().toISOString();
    const nextSegments = prev.map((seg, idx) =>
      idx === prev.length - 1 && !seg.clearedAt ? { ...seg, clearedAt: nowIso } : seg,
    );
    nextSegments.push({ sessionId: trimmed, createdAt: nowIso });
    const nextState: QuickChatState = { version: 1, cwd, segments: nextSegments };
    await writeJsonAtomic(filePath, nextState);
    return nextState;
  });
}

/**
 * Seal the active Quick Chat segment with `clearedAt` so the next prompt starts
 * a fresh remote ACP session while keeping all earlier segments scrollable.
 * Idempotent if already cleared or empty.
 */
export async function clearQuickChatContext(): Promise<QuickChatState> {
  const filePath = getQuickChatFilePath();
  return serializeFileWrite(filePath, async () => {
    const cwd = await ensureQuickChatWorkspaceDir();
    const prev = await readSegments(filePath, true);
    if (prev.length === 0 || prev[prev.length - 1].clearedAt) {
      return { version: 1, cwd, segments: prev };
    }
    const nowIso = new Date().toISOString();
    const nextSegments = prev.map((seg, idx) =>
      idx === prev.length - 1 ? { ...seg, clearedAt: nowIso } : seg,
    );
    const nextState: QuickChatState = { version: 1, cwd, segments: nextSegments };
    await writeJsonAtomic(filePath, nextState);
    return nextState;
  });
}
