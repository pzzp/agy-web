import { open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';
import { resolveDataFilePath } from './agyWebConfig.js';

export type SessionConfigValue = string | boolean;

export interface PersistedSessionConfig {
  /** Authoritative map of all session-scoped `configOptions` (`id -> currentValue`). */
  options: Record<string, SessionConfigValue>;
  updatedAt?: number;
}

export type PersistedSessionConfigMap = Record<string, PersistedSessionConfig>;

export interface ConfigOptionSpec {
  type: 'select' | 'boolean';
  currentValue?: SessionConfigValue;
  values?: Set<string>;
}

const MAX_SAVED_SESSIONS = 2000;
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let loadedPath: string | null = null;
let cachedMap: PersistedSessionConfigMap | null = null;

function getStorePaths(): { readPath: string; writePath: string } {
  return resolveDataFilePath('session-config.json', [
    'AGY_WEB_SESSION_CONFIG_FILE',
    'ACP_SESSION_CONFIG_FILE',
  ]);
}

/** Reset in-memory cache (intended for unit tests). */
export function resetSessionConfigStoreCacheForTests(): void {
  loadedPath = null;
  cachedMap = null;
}

function sanitizeOptionsMap(raw: unknown): Record<string, SessionConfigValue> {
  const out: Record<string, SessionConfigValue> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || FORBIDDEN_KEYS.has(k) || k === 'updatedAt') continue;
    if (typeof v === 'string' && v.trim()) {
      out[k] = v.trim();
    } else if (typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

function sanitizeEntry(raw: unknown): PersistedSessionConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  // Accept both `{ options: { ... } }` and legacy flat `{ model, thought_level, mode }`.
  const options =
    obj.options && typeof obj.options === 'object' && !Array.isArray(obj.options)
      ? sanitizeOptionsMap(obj.options)
      : sanitizeOptionsMap(obj);
  if (Object.keys(options).length === 0) return null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt)
      ? obj.updatedAt
      : undefined;
  return updatedAt !== undefined ? { options, updatedAt } : { options };
}

function sanitizeMap(raw: unknown): PersistedSessionConfigMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.create(null);
  const out: PersistedSessionConfigMap = Object.create(null);
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || FORBIDDEN_KEYS.has(k)) continue;
    const clean = sanitizeEntry(v);
    if (clean) out[k] = clean;
  }
  return out;
}

async function loadMapFromDisk(readPath: string, strict: boolean): Promise<PersistedSessionConfigMap | null> {
  try {
    const raw = await readFile(readPath, 'utf-8');
    const parsed = sanitizeMap(JSON.parse(raw));
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return Object.create(null);
    }
    if (strict) {
      throw err;
    }
    console.warn(`[agy-web] failed to load session config store ${readPath}:`, err);
    return null;
  }
}

async function ensureLoaded(strict = false): Promise<PersistedSessionConfigMap | null> {
  const { readPath, writePath } = getStorePaths();
  if (cachedMap && loadedPath === writePath) return cachedMap;
  const parsed = await loadMapFromDisk(readPath, strict);
  if (parsed !== null) {
    loadedPath = writePath;
    cachedMap = parsed;
  }
  return parsed;
}

export async function getSavedSessionConfig(
  sessionId: string,
): Promise<PersistedSessionConfig | undefined> {
  if (!sessionId || FORBIDDEN_KEYS.has(sessionId)) return undefined;
  const storePath = getStorePaths().writePath;
  return serializeFileWrite(storePath, async () => {
    const map = await ensureLoaded(false);
    if (!map) return undefined;
    return Object.prototype.hasOwnProperty.call(map, sessionId) ? map[sessionId] : undefined;
  });
}

function optionsMapsEqual(
  a: Record<string, SessionConfigValue> | undefined,
  b: Record<string, SessionConfigValue>,
): boolean {
  if (!a) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

export async function saveSessionConfig(
  sessionId: string,
  optionsPatch: Record<string, SessionConfigValue>,
): Promise<void> {
  const sid = sessionId.trim();
  if (!sid || FORBIDDEN_KEYS.has(sid)) return;
  const cleanPatch = sanitizeOptionsMap(optionsPatch);
  if (Object.keys(cleanPatch).length === 0) return;

  const storePath = getStorePaths().writePath;
  await serializeFileWrite(storePath, async () => {
    const map = (await ensureLoaded(true))!;
    const prev = Object.prototype.hasOwnProperty.call(map, sid) ? map[sid] : undefined;
    const mergedOptions: Record<string, SessionConfigValue> = {
      ...(prev?.options ?? {}),
      ...cleanPatch,
    };
    if (optionsMapsEqual(prev?.options, mergedOptions)) return;

    const nextMap: PersistedSessionConfigMap = Object.assign(Object.create(null), map);
    nextMap[sid] = {
      options: mergedOptions,
      updatedAt: Date.now(),
    };

    const keys = Object.keys(nextMap);
    if (keys.length > MAX_SAVED_SESSIONS) {
      keys.sort((a, b) => (nextMap[a].updatedAt ?? 0) - (nextMap[b].updatedAt ?? 0));
      const excess = keys.length - MAX_SAVED_SESSIONS;
      for (let i = 0; i < excess; i++) {
        if (keys[i] !== sid) delete nextMap[keys[i]];
      }
    }

    await writeJsonAtomic(storePath, nextMap);
    cachedMap = nextMap;
  });
}

export async function deleteSavedSessionConfig(sessionId: string): Promise<void> {
  const sid = sessionId.trim();
  if (!sid || FORBIDDEN_KEYS.has(sid)) return;
  const storePath = getStorePaths().writePath;
  await serializeFileWrite(storePath, async () => {
    const map = (await ensureLoaded(true))!;
    if (!Object.prototype.hasOwnProperty.call(map, sid)) return;
    const nextMap: PersistedSessionConfigMap = Object.assign(Object.create(null), map);
    delete nextMap[sid];
    await writeJsonAtomic(storePath, nextMap);
    cachedMap = nextMap;
  });
}

/** Extract all session-scoped `configOptions` (`id -> currentValue`) regardless of option ID or type. */
export function extractPersistedConfigFromOptions(
  configOptions: unknown,
): Record<string, SessionConfigValue> | null {
  if (!Array.isArray(configOptions)) return null;
  const out: Record<string, SessionConfigValue> = {};
  for (const item of configOptions) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id || FORBIDDEN_KEYS.has(id)) continue;
    if (typeof rec.currentValue === 'string' && rec.currentValue.trim()) {
      out[id] = rec.currentValue.trim();
    } else if (typeof rec.currentValue === 'boolean') {
      out[id] = rec.currentValue;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Inspect type, currentValue, and valid select values for any `configId` in an ACP `configOptions` array. */
export function collectOptionSpec(
  configOptions: unknown,
  configId: string,
): ConfigOptionSpec | null {
  if (!Array.isArray(configOptions)) return null;
  for (const item of configOptions) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.id !== configId) continue;
    if (rec.type === 'boolean') {
      return {
        type: 'boolean',
        currentValue: typeof rec.currentValue === 'boolean' ? rec.currentValue : undefined,
      };
    }
    const values = new Set<string>();
    if (Array.isArray(rec.options)) {
      for (const opt of rec.options) {
        if (!opt || typeof opt !== 'object') continue;
        const optRec = opt as Record<string, unknown>;
        if (typeof optRec.value === 'string') {
          values.add(optRec.value);
        } else if (Array.isArray(optRec.options)) {
          for (const nested of optRec.options) {
            if (
              nested &&
              typeof nested === 'object' &&
              typeof (nested as Record<string, unknown>).value === 'string'
            ) {
              values.add((nested as Record<string, unknown>).value as string);
            }
          }
        }
      }
    }
    return {
      type: 'select',
      currentValue: typeof rec.currentValue === 'string' ? rec.currentValue : undefined,
      values,
    };
  }
  return null;
}

/**
 * Parse a transcript `PLANNER_RESPONSE.model` string (e.g. `gemini-4-carbon-high`)
 * against the available `model` and `thought_level` options advertised by the agent.
 */
export function parseTranscriptModelIntoConfig(
  rawModel: string,
  configOptions: unknown,
): Record<string, SessionConfigValue> | null {
  const trimmed = rawModel.trim();
  if (!trimmed) return null;
  const modelValues = collectOptionSpec(configOptions, 'model')?.values ?? new Set<string>();
  const thoughtValues = collectOptionSpec(configOptions, 'thought_level')?.values ?? new Set<string>();

  if (modelValues.has(trimmed)) {
    return { model: trimmed };
  }

  let bestModel: string | null = null;
  let bestThought: string | null = null;
  for (const candidateModel of modelValues) {
    if (!trimmed.startsWith(`${candidateModel}-`)) continue;
    const suffix = trimmed.slice(candidateModel.length + 1);
    if (thoughtValues.has(suffix)) {
      if (!bestModel || candidateModel.length > bestModel.length) {
        bestModel = candidateModel;
        bestThought = suffix;
      }
    }
  }
  if (bestModel) {
    return {
      model: bestModel,
      ...(bestThought ? { thought_level: bestThought } : {}),
    };
  }
  return null;
}

/**
 * Cold-seed fallback for pre-existing sessions without an entry in
 * `session-config.json`: read only the last 64 KiB of the session's
 * `transcript.jsonl` to inspect the most recent `PLANNER_RESPONSE.model`.
 */
export async function inferSessionConfigFromTranscriptTail(
  sessionId: string,
  configOptions: unknown,
  brainRoot?: string,
): Promise<Record<string, SessionConfigValue> | null> {
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) return null;
  const root =
    brainRoot ??
    (process.env.AGY_BRAIN_DIR?.trim() ||
      join(homedir(), '.gemini', 'antigravity-cli', 'brain'));
  const transcriptPath = join(root, sessionId, '.system_generated', 'logs', 'transcript.jsonl');

  let tailText = '';
  try {
    const fh = await open(transcriptPath, 'r');
    try {
      const info = await fh.stat();
      if (info.size <= 0) return null;
      const readLen = Math.min(info.size, TRANSCRIPT_TAIL_BYTES);
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, info.size - readLen);
      tailText = buf.subarray(0, bytesRead).toString('utf-8');
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }

  const lines = tailText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes('"model"')) continue;
    try {
      const obj = JSON.parse(line) as { type?: unknown; model?: unknown };
      if (obj.type === 'PLANNER_RESPONSE' && typeof obj.model === 'string' && obj.model.trim()) {
        const parsed = parseTranscriptModelIntoConfig(obj.model, configOptions);
        if (parsed) return parsed;
      }
    } catch {
      // Skip partial leading line
    }
  }
  return null;
}
