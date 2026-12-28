import { copyFile, readFile, rename } from 'node:fs/promises';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';
import { resolveDataFilePath } from './agyWebConfig.js';

export interface SessionPrefsData {
  pinned: string[];
  order: string[];
  archived: string[];
  titles: Record<string, string>;
}

export type SessionPrefPatch =
  | { op: 'pin'; sessionId: string }
  | { op: 'unpin'; sessionId: string }
  | { op: 'reorderPinned'; order: string[] }
  | { op: 'promote'; sessionId: string }
  | { op: 'reorderOrder'; order: string[] }
  | { op: 'archive'; sessionId: string }
  | { op: 'unarchive'; sessionId: string }
  | { op: 'rename'; sessionId: string; title: string };

const MAX_ORDER_ENTRIES = 500;

function mergeOrderSlice(current: string[], slice: string[]): string[] {
  const cleanSlice = Array.from(
    new Set(slice.map((id) => String(id).trim()).filter(Boolean)),
  );
  if (cleanSlice.length === 0) return current;
  const sliceSet = new Set(cleanSlice);
  const slotIndices: number[] = [];
  for (let i = 0; i < current.length; i++) {
    if (sliceSet.has(current[i])) slotIndices.push(i);
  }
  if (slotIndices.length === 0) {
    return [...current, ...cleanSlice];
  }
  const result: string[] = [];
  let sliceCursor = 0;
  const lastSlot = slotIndices[slotIndices.length - 1];
  for (let i = 0; i < current.length; i++) {
    if (sliceSet.has(current[i])) {
      if (sliceCursor < cleanSlice.length) {
        result.push(cleanSlice[sliceCursor++]);
      }
      if (i === lastSlot) {
        while (sliceCursor < cleanSlice.length) {
          result.push(cleanSlice[sliceCursor++]);
        }
      }
    } else {
      result.push(current[i]);
    }
  }
  return result;
}

function getStorePaths(): { readPath: string; writePath: string } {
  return resolveDataFilePath('session-prefs.json', [
    'AGY_WEB_SESSION_PREFS_FILE',
    'ACP_SESSION_PREFS_FILE',
  ]);
}

function sanitize(raw: unknown): SessionPrefsData {
  if (!raw || typeof raw !== 'object') {
    return { pinned: [], order: [], archived: [], titles: {} };
  }
  const obj = raw as Record<string, unknown>;
  const pinned = Array.isArray(obj.pinned)
    ? Array.from(new Set(obj.pinned.map(String).filter(Boolean)))
    : [];
  const order = Array.isArray(obj.order)
    ? Array.from(new Set(obj.order.map(String).filter(Boolean))).slice(0, MAX_ORDER_ENTRIES)
    : [];
  const archived = Array.isArray(obj.archived)
    ? Array.from(new Set(obj.archived.map(String).filter(Boolean)))
    : [];
  const titles: Record<string, string> = {};
  if (obj.titles && typeof obj.titles === 'object' && !Array.isArray(obj.titles)) {
    for (const [k, v] of Object.entries(obj.titles as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (typeof v === 'string' && v.trim()) {
        titles[k] = v.trim();
      }
    }
  }
  return { pinned, order, archived, titles };
}

async function backupCorruptPrefsFile(
  storePath: string,
  parseErr: unknown,
): Promise<SessionPrefsData> {
  const emptyPrefs: SessionPrefsData = { pinned: [], order: [], archived: [], titles: {} };
  return serializeFileWrite(storePath, async () => {
    // Re-read under the write lock so a concurrent valid save is never
    // mistakenly renamed to `.corrupt.<ts>` due to a stale lock-free read.
    let freshRaw: string;
    try {
      freshRaw = await readFile(storePath, 'utf-8');
    } catch (recheckErr) {
      if ((recheckErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return emptyPrefs;
      }
      throw recheckErr;
    }
    try {
      const freshParsed = JSON.parse(freshRaw) as unknown;
      if (freshParsed && typeof freshParsed === 'object' && !Array.isArray(freshParsed)) {
        return sanitize(freshParsed);
      }
    } catch {
      // Confirmed still corrupt JSON under the lock; proceed to backup.
    }

    const backupPath = `${storePath}.corrupt.${Date.now()}`;
    console.warn(
      `[acp-server] corrupt session prefs file at ${storePath}; backing up to ${backupPath}:`,
      parseErr,
    );
    try {
      await rename(storePath, backupPath);
    } catch (renameErr) {
      try {
        await copyFile(storePath, backupPath);
        await writeJsonAtomic(storePath, emptyPrefs);
      } catch {
        throw parseErr instanceof Error ? parseErr : renameErr;
      }
    }
    return emptyPrefs;
  });
}

async function readStoreUnlocked(storePath: string): Promise<SessionPrefsData> {
  let raw: string;
  try {
    raw = await readFile(storePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { pinned: [], order: [], archived: [], titles: {} };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Expected root JSON object in session prefs');
    }
  } catch (err) {
    if (err instanceof SyntaxError) {
      return backupCorruptPrefsFile(storePath, err);
    }
    throw err;
  }

  return sanitize(parsed);
}

export async function loadSessionPrefs(): Promise<SessionPrefsData> {
  return readStoreUnlocked(getStorePaths().readPath);
}

export async function saveSessionPrefs(prefs: unknown): Promise<SessionPrefsData> {
  const clean = sanitize(prefs);
  const storePath = getStorePaths().writePath;
  return serializeFileWrite(storePath, async () => {
    await writeJsonAtomic(storePath, clean);
    return clean;
  });
}

export async function patchSessionPrefs(patch: SessionPrefPatch): Promise<SessionPrefsData> {
  const { readPath, writePath } = getStorePaths();
  return serializeFileWrite(writePath, async () => {
    const current = await readStoreUnlocked(readPath);

    let pinned = current.pinned;
    let order = current.order;
    let archived = current.archived;
    const titles = { ...current.titles };

    if (patch.op === 'reorderPinned') {
      const currentSet = new Set(current.pinned);
      const validSlice = patch.order
        .map((rawId) => String(rawId).trim())
        .filter((id) => Boolean(id) && currentSet.has(id));
      pinned = mergeOrderSlice(current.pinned, validSlice);
    } else if (patch.op === 'reorderOrder') {
      order = mergeOrderSlice(current.order, patch.order);
    } else {
      const sid = patch.sessionId.trim();
      if (!sid) return current;

      switch (patch.op) {
        case 'pin':
          pinned = [sid, ...pinned.filter((id) => id !== sid)];
          break;
        case 'unpin':
          pinned = pinned.filter((id) => id !== sid);
          order = [sid, ...order.filter((id) => id !== sid)];
          break;
        case 'promote':
          order = [sid, ...order.filter((id) => id !== sid)];
          break;
        case 'archive':
          archived = archived.includes(sid) ? archived : [...archived, sid];
          pinned = pinned.filter((id) => id !== sid);
          break;
        case 'unarchive':
          archived = archived.filter((id) => id !== sid);
          order = [sid, ...order.filter((id) => id !== sid)];
          break;
        case 'rename': {
          const trimmed = patch.title.trim();
          if (trimmed) {
            titles[sid] = trimmed;
          } else {
            delete titles[sid];
          }
          break;
        }
      }
    }

    const next = sanitize({ pinned, order, archived, titles });
    await writeJsonAtomic(writePath, next);
    return next;
  });
}
