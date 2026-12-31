import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';
import {
  buildAgySubprocessEnv,
  getEffectiveProxySummary,
  loadAgyWebConfig,
} from './agyWebConfig.js';

const execFileAsync = promisify(execFile);

export interface AgyUsageRow {
  model: string;
  metric: string;
  percent: string;
  resetAt?: string;
}

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: 'weekly' | '5h' | string;
  remainingFraction: number;
  resetTime?: string;
  description?: string;
}

export interface AgyQuotaGroup {
  name: string;
  description?: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyQuotaResponse {
  groups: AgyQuotaGroup[];
  description?: string;
  fetchedAt: string;
}

export interface AgySettingsResponse {
  path: string;
  settings: Record<string, unknown>;
  revision: string;
}

export class SettingsConflictError extends Error {
  readonly currentRevision: string;

  constructor(
    currentRevision: string,
    message = 'Settings file was modified since it was last read',
  ) {
    super(message);
    this.name = 'SettingsConflictError';
    this.currentRevision = currentRevision;
  }
}

export interface AgyModelEntry {
  id: string;
  name: string;
}

export interface AgyStatusResponse {
  usage: AgyUsageRow[];
  usageRaw: string;
  plugins: string;
  mcp: string;
  models?: AgyModelEntry[];
}

function getAgySettingsPath(): string {
  return (
    process.env.AGY_SETTINGS_FILE ??
    join(homedir(), '.gemini', 'antigravity-cli', 'settings.json')
  );
}

function computeRevision(raw: string): string {
  return createHash('sha256').update(raw, 'utf-8').digest('hex');
}

async function readCurrentRevision(path: string): Promise<string> {
  try {
    const raw = await readFile(path, 'utf-8');
    return computeRevision(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 'missing';
    }
    throw err;
  }
}

export async function readAgySettings(): Promise<AgySettingsResponse> {
  const path = getAgySettingsPath();
  try {
    const raw = await readFile(path, 'utf-8');
    const revision = computeRevision(raw);
    const parsed = JSON.parse(raw);
    const settings =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    return { path, settings, revision };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { path, settings: {}, revision: 'missing' };
    }
    throw err;
  }
}

export async function writeAgySettings(
  settings: Record<string, unknown>,
  expectedRevision?: string,
): Promise<AgySettingsResponse> {
  const path = getAgySettingsPath();
  return serializeFileWrite(path, async () => {
    if (expectedRevision !== undefined) {
      const currentRevision = await readCurrentRevision(path);
      if (expectedRevision !== currentRevision) {
        throw new SettingsConflictError(currentRevision);
      }
    }
    await writeJsonAtomic(path, settings);
    const serialized = JSON.stringify(settings, null, 2) + '\n';
    return { path, settings, revision: computeRevision(serialized) };
  });
}

async function runAgySubcommand(
  command: string,
  args: string[],
  proxyOpts?: { proxy?: string; noProxy?: string },
): Promise<string> {
  try {
    const cfg = await loadAgyWebConfig();
    const summary = getEffectiveProxySummary(cfg, proxyOpts?.proxy);
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: 8000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env: buildAgySubprocessEnv({
        proxy: summary.effectiveProxy || undefined,
        noProxy: proxyOpts?.noProxy ?? summary.noProxy,
      }),
    });
    return (stdout || stderr || '').trim();
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const out = (e.stdout || e.stderr || '').trim();
    return out || e.message || 'Unavailable';
  }
}

export function stripTerminalControlChars(raw: string): string {
  // Strip ANSI escape sequences and carriage-return spinner frames without
  // wiping Windows CRLF (`\r\n`) line endings.
  // eslint-disable-next-line no-control-regex
  const noAnsi = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r\n/g, '\n');
  return noAnsi
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const frames = line.split('\r');
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i].length > 0) return frames[i];
      }
      return '';
    })
    .join('\n');
}

export function parseUsageOutput(raw: string): AgyUsageRow[] {
  const cleaned = stripTerminalControlChars(raw);
  const rows: AgyUsageRow[] = [];
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.toLowerCase() === 'quota:') continue;
    const cols = trimmed.includes('\t')
      ? trimmed.split('\t').map((c) => c.trim())
      : trimmed.split(/\s{2,}/).map((c) => c.trim());
    if (cols.length >= 3 && /\d+%/.test(cols[2])) {
      rows.push({
        model: cols[0],
        metric: cols[1],
        percent: cols[2],
        ...(cols[3] ? { resetAt: cols[3] } : {}),
      });
    }
  }
  return rows;
}

function parseModelsOutput(raw: string): AgyModelEntry[] {
  const cleaned = stripTerminalControlChars(raw);
  const models: AgyModelEntry[] = [];
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.toLowerCase().startsWith('fetching ')) continue;
    const cols = trimmed.includes('\t')
      ? trimmed.split('\t').map((c) => c.trim())
      : trimmed.split(/\s{2,}/).map((c) => c.trim());
    if (cols.length >= 2 && cols[0] && cols[1]) {
      models.push({ id: cols[0], name: cols[1] });
    }
  }
  return models;
}

export async function readAgyStatus(
  agentCommand: string,
  proxyOpts?: { proxy?: string; noProxy?: string },
): Promise<AgyStatusResponse> {
  const [usageRaw, plugins, mcp, modelsRaw] = await Promise.all([
    runAgySubcommand(agentCommand, ['usage'], proxyOpts),
    runAgySubcommand(agentCommand, ['plugin', 'list'], proxyOpts),
    runAgySubcommand(agentCommand, ['mcp', 'list'], proxyOpts),
    runAgySubcommand(agentCommand, ['models'], proxyOpts),
  ]);
  return {
    usage: parseUsageOutput(usageRaw),
    usageRaw: stripTerminalControlChars(usageRaw).trim(),
    plugins: stripTerminalControlChars(plugins).trim(),
    mcp: stripTerminalControlChars(mcp).trim(),
    models: parseModelsOutput(modelsRaw),
  };
}

const QUOTA_CACHE_TTL_MS = 45_000;
const QUOTA_FORCE_COOLDOWN_MS = 5_000;

let quotaCache: { data: AgyQuotaResponse; fetchedAtMs: number; command: string } | null = null;
let inFlightQuota: Promise<AgyQuotaResponse> | null = null;

function clampFraction(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function parseQuotaJson(raw: string): Omit<AgyQuotaResponse, 'fetchedAt'> | null {
  const cleaned = stripTerminalControlChars(raw).trim();
  if (!cleaned) return null;
  // Locate the JSON object even if any spinner/prefix bytes preceded it.
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const cmd = parsed.command as Record<string, unknown> | undefined;
  const data = (cmd?.data ?? parsed.data ?? parsed) as Record<string, unknown> | undefined;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : null;
  if (!rawGroups) return null;

  const groups: AgyQuotaGroup[] = [];
  for (const item of rawGroups) {
    if (!item || typeof item !== 'object') continue;
    const g = item as Record<string, unknown>;
    const name = typeof g.name === 'string' ? g.name.trim() : '';
    if (!name) continue;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: AgyQuotaBucket[] = [];
    for (const bItem of rawBuckets) {
      if (!bItem || typeof bItem !== 'object') continue;
      const b = bItem as Record<string, unknown>;
      const bName = typeof b.name === 'string' ? b.name.trim() : '';
      const win = typeof b.window === 'string' ? b.window.trim() : '';
      const id = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : `${name}:${win || bName}`;
      buckets.push({
        id,
        name: bName || win || id,
        window: win || (bName.toLowerCase().includes('week') ? 'weekly' : '5h'),
        remainingFraction: clampFraction(b.remaining_fraction ?? b.remainingFraction),
        ...(typeof b.reset_time === 'string' && b.reset_time.trim()
          ? { resetTime: b.reset_time.trim() }
          : typeof b.resetTime === 'string' && b.resetTime.trim()
            ? { resetTime: b.resetTime.trim() }
            : {}),
        ...(typeof b.description === 'string' && b.description.trim()
          ? { description: b.description.trim() }
          : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({
        name,
        ...(typeof g.description === 'string' && g.description.trim()
          ? { description: g.description.trim() }
          : {}),
        buckets,
      });
    }
  }

  return {
    groups,
    ...(typeof data?.description === 'string' && data.description.trim()
      ? { description: data.description.trim() }
      : {}),
  };
}

function fallbackQuotaFromTextRows(rows: AgyUsageRow[]): Omit<AgyQuotaResponse, 'fetchedAt'> {
  const byModel = new Map<string, AgyQuotaBucket[]>();
  for (const row of rows) {
    const m = row.percent.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!m) continue;
    const pct = Number(m[1]);
    const metricLower = row.metric.toLowerCase();
    const win = metricLower.includes('week')
      ? 'weekly'
      : metricLower.includes('5') || metricLower.includes('five') || metricLower.includes('hour')
        ? '5h'
        : metricLower;
    const list = byModel.get(row.model) ?? [];
    list.push({
      id: `${row.model}:${win}`,
      name: row.metric,
      window: win,
      remainingFraction: clampFraction(pct / 100),
      ...(row.resetAt ? { resetTime: row.resetAt } : {}),
    });
    byModel.set(row.model, list);
  }
  const groups: AgyQuotaGroup[] = [];
  for (const [name, buckets] of byModel.entries()) {
    groups.push({ name, buckets });
  }
  return { groups };
}

export async function readAgyQuota(
  agentCommand: string,
  options?: { force?: boolean; proxy?: string; noProxy?: string },
): Promise<AgyQuotaResponse> {
  const now = Date.now();
  const ttl = options?.force ? QUOTA_FORCE_COOLDOWN_MS : QUOTA_CACHE_TTL_MS;
  if (quotaCache && quotaCache.command === agentCommand && now - quotaCache.fetchedAtMs < ttl) {
    return quotaCache.data;
  }
  if (inFlightQuota) {
    return inFlightQuota;
  }

  const run = (async (): Promise<AgyQuotaResponse> => {
    const raw = await runAgySubcommand(agentCommand, ['usage', '--json'], options);
    let parsed = parseQuotaJson(raw);
    if (!parsed || parsed.groups.length === 0) {
      const textRows = parseUsageOutput(raw);
      if (textRows.length > 0) {
        parsed = fallbackQuotaFromTextRows(textRows);
      }
    }
    const data: AgyQuotaResponse = {
      groups: parsed?.groups ?? [],
      ...(parsed?.description ? { description: parsed.description } : {}),
      fetchedAt: new Date().toISOString(),
    };
    if (data.groups.length > 0) {
      quotaCache = { data, fetchedAtMs: Date.now(), command: agentCommand };
    }
    return data;
  })();

  inFlightQuota = run;
  try {
    return await run;
  } finally {
    if (inFlightQuota === run) {
      inFlightQuota = null;
    }
  }
}
