import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { PersistentAcpBridge } from '../bridge.js';
import type { BrowserBridge } from '../browserBridge.js';
import { isBrowserExtensionOrigin } from '../browserBridge.js';
import type { BuildInfo } from '../buildInfo.js';
import { watchWorkspace } from '../fileSystem.js';
import type { TrackedAcpTask } from '../sessionInspector.js';
import { hasPersistedWorkspaces } from '../workspaces.js';
import {
  getEffectiveProxySummary,
  loadAgyWebConfig,
  resolveAgyBinary,
} from '../agyWebConfig.js';

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

export const COMPRESSIBLE_STATIC_EXTS = new Set(['.js', '.css', '.html', '.json', '.svg', '.wasm']);
export const ACTIVE_CONTENT_EXTS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs']);
export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function jsonRes(data: unknown, status = 200, noStore = false): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(noStore ? { 'Cache-Control': 'no-store' } : {}),
    },
  });
}

export function errorRes(err: unknown, fallback: string): Response {
  if (err instanceof HttpError) return jsonRes({ error: err.message }, err.status);
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return jsonRes({ error: 'File or directory not found' }, 404);
  if (code === 'EACCES' || code === 'EPERM') return jsonRes({ error: 'Permission denied' }, 403);
  return jsonRes({ error: err instanceof Error ? err.message : fallback }, 500);
}

export function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'Malformed URI parameter');
  }
}

function normalizeHostPort(host: string, protocol: string): string {
  const lower = host.trim().toLowerCase();
  if (protocol === 'http:' && lower.endsWith(':80')) return lower.slice(0, -3);
  if (protocol === 'https:' && lower.endsWith(':443')) return lower.slice(0, -4);
  return lower;
}

export function isAllowedOrigin(req: Request, extraAllowedOrigins?: ReadonlySet<string>): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  if (extraAllowedOrigins?.has(origin)) return true;
  try {
    const originUrl = new URL(origin);
    const reqHost = (
      req.headers.get('x-forwarded-host') ??
      req.headers.get('host') ??
      ''
    )
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (
      reqHost &&
      normalizeHostPort(originUrl.host, originUrl.protocol) ===
        normalizeHostPort(reqHost, originUrl.protocol)
    ) {
      return true;
    }
    const localHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
    if (localHosts.has(originUrl.hostname.toLowerCase())) {
      const reqHostname = reqHost.replace(/:\d+$/, '');
      if (!reqHostname || localHosts.has(reqHostname)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isLoopbackDirect(req: Request, remoteAddr: string): boolean {
  if (
    req.headers.get('x-forwarded-for') ||
    req.headers.get('x-real-ip') ||
    req.headers.get('forwarded') ||
    req.headers.get('origin') ||
    req.headers.get('sec-fetch-site') ||
    req.headers.get('sec-fetch-mode') ||
    req.headers.get('sec-fetch-dest')
  ) {
    return false;
  }
  return remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
}

export function checkApiCsrf(
  req: Request,
  pathname: string,
  extraAllowedOrigins?: ReadonlySet<string>,
): Response | null {
  if (!MUTATING_METHODS.has(req.method) || !pathname.startsWith('/api/')) {
    return null;
  }
  const isExtRoute =
    pathname === '/api/browser-bridge/poll' || pathname === '/api/browser-bridge/reply';
  const originAllowed =
    isAllowedOrigin(req, extraAllowedOrigins) ||
    (isExtRoute && isBrowserExtensionOrigin(req.headers.get('origin') ?? undefined));
  if (!originAllowed) {
    return jsonRes({ error: 'Forbidden origin' }, 403);
  }
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  if (pathname === '/api/upload') {
    if (!ct.startsWith('application/octet-stream')) {
      return jsonRes({ error: 'Expected Content-Type: application/octet-stream' }, 415);
    }
  } else if (!ct.startsWith('application/json')) {
    return jsonRes({ error: 'Expected Content-Type: application/json' }, 415);
  }
  return null;
}

export async function readRawBody(req: Request, maxBytes = 25 * 1024 * 1024): Promise<Uint8Array> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new HttpError(413, `Request body exceeds limit (${maxBytes} bytes)`);
    }
  }
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, `Request body exceeds limit (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readJsonBody(req: Request, maxBytes = 1024 * 1024): Promise<unknown> {
  const buf = await readRawBody(req, maxBytes);
  if (buf.byteLength === 0) return {};
  const text = new TextDecoder().decode(buf);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

export async function serveNodeDiskFile(
  filePath: string,
  headers: Record<string, string>,
  headOnly = false,
): Promise<Response | null> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return null;
  }
  if (!info.isFile()) return null;
  const mergedHeaders: Record<string, string> = {
    'Content-Length': String(info.size),
    ...headers,
  };
  if (headOnly) {
    return new Response(null, { status: 200, headers: mergedHeaders });
  }
  const stream = createReadStream(filePath);
  return new Response(Readable.toWeb(stream) as unknown as BodyInit, {
    status: 200,
    headers: mergedHeaders,
  });
}

// ── Shared SSE workspace watch pool ──────────────────────────────────────────

interface WatchGroup {
  senders: Set<(frame: string) => void>;
  unwatch: () => void;
  pendingDirs: Map<string, Set<string>>;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

export interface WorkspaceWatchPool {
  subscribe(watchCwd: string, send: (frame: string) => void): () => void;
  shutdown(): void;
}

export function createWorkspaceWatchPool(): WorkspaceWatchPool {
  const watchGroups = new Map<string, WatchGroup>();

  function subscribe(watchCwd: string, send: (frame: string) => void): () => void {
    let group = watchGroups.get(watchCwd);
    if (!group) {
      const pendingDirs = new Map<string, Set<string>>();
      const newGroup: WatchGroup = {
        senders: new Set(),
        pendingDirs,
        flushTimer: null,
        unwatch: () => {},
      };
      const flush = () => {
        newGroup.flushTimer = null;
        const entries = Array.from(newGroup.pendingDirs.entries());
        newGroup.pendingDirs.clear();
        for (const [dirPath, fileSet] of entries) {
          const filePaths = Array.from(fileSet).filter(Boolean);
          const items = filePaths.length > 0 ? filePaths : [undefined];
          for (const filePath of items) {
            const frame = `data: ${JSON.stringify({
              type: 'directory',
              cwd: watchCwd,
              path: dirPath,
              ...(filePath ? { filePath } : {}),
            })}\n\n`;
            for (const fn of newGroup.senders) {
              try {
                fn(frame);
              } catch {
                newGroup.senders.delete(fn);
              }
            }
          }
        }
      };
      newGroup.unwatch = watchWorkspace({
        cwd: watchCwd,
        onChange: (dirPath, filePath) => {
          let set = newGroup.pendingDirs.get(dirPath);
          if (!set) {
            set = new Set();
            newGroup.pendingDirs.set(dirPath, set);
          }
          set.add(filePath ?? '');
          if (!newGroup.flushTimer) {
            newGroup.flushTimer = setTimeout(flush, 160);
          }
        },
      });
      group = newGroup;
      watchGroups.set(watchCwd, group);
    }

    group.senders.add(send);
    return () => {
      const g = watchGroups.get(watchCwd);
      if (!g) return;
      g.senders.delete(send);
      if (g.senders.size === 0) {
        if (g.flushTimer) clearTimeout(g.flushTimer);
        g.unwatch();
        watchGroups.delete(watchCwd);
      }
    };
  }

  function shutdown(): void {
    for (const group of watchGroups.values()) {
      if (group.flushTimer) clearTimeout(group.flushTimer);
      group.unwatch();
    }
    watchGroups.clear();
  }

  return { subscribe, shutdown };
}

// ── Shared daemon / local-bridge state client ────────────────────────────────

export interface DaemonHealthSummary {
  reachable: boolean;
  agentPid: number | null;
  agentStartedAtMs?: number | null;
  proxy?: string;
  proxySource?: string;
  version?: string;
  commit?: string;
  buildDate?: string;
}

export interface ActiveSessionState {
  agentPid: number | null;
  agentStartedAtMs: number | null;
  activePromptIds: string[];
  pendingPermissionIds: string[];
  touchedSessionIds?: string[];
  trackedTasks?: TrackedAcpTask[];
  dismissedSchedules?: string[];
  dismissedSubagents?: string[];
}

export interface DiscoveredSessionSummary {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}

export interface DaemonClient {
  queryHealth(): Promise<DaemonHealthSummary>;
  queryActiveSessionState(): Promise<ActiveSessionState>;
  discoverSessionCwds(): Promise<string[]>;
  listSessions?(): Promise<DiscoveredSessionSummary[]>;
  triggerBackgroundCwdsRefresh(): void;
  notifyActivityRefresh(removedTask?: { sessionId: string; taskId: string }): void;
  notifyDismissSubagent(sessionId: string, subagentId: string): Promise<void>;
  notifyDismissSchedule(sessionId: string, taskId: string): Promise<void>;
  reloadAgent(patch?: { agyBin?: string; proxy?: string; noProxy?: string }): Promise<boolean>;
}

export interface DaemonClientOptions {
  daemonHttpUrl: string;
  localBridge: PersistentAcpBridge | null;
  buildInfo: BuildInfo;
  getAgyBin(): string;
  setAgyBin(path: string): void;
  agyBinOption?: string;
  proxyOption?: string;
  noProxyOption?: string;
  effectiveProxy: string;
  proxySource: string;
}

export function createDaemonClient(opts: DaemonClientOptions): DaemonClient {
  const { daemonHttpUrl, localBridge } = opts;

  let cachedCwds: string[] = [];
  let cachedCwdsAt = 0;
  let cwdsRefreshPromise: Promise<void> | null = null;
  const CWDS_TTL_MS = 30_000;

  async function refreshSessionCwds(): Promise<string[]> {
    if (daemonHttpUrl) {
      try {
        const resp = await fetch(`${daemonHttpUrl}/internal/session-cwds`, {
          signal: AbortSignal.timeout(4000),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { cwds?: unknown };
          if (Array.isArray(data.cwds)) {
            cachedCwds = data.cwds.filter((v): v is string => typeof v === 'string');
            cachedCwdsAt = Date.now();
          }
        }
      } catch {
        // Non-fatal
      }
      return cachedCwds;
    }
    if (localBridge) {
      cachedCwds = await localBridge.discoverSessionCwds();
      cachedCwdsAt = Date.now();
    }
    return cachedCwds;
  }

  function triggerBackgroundCwdsRefresh(): void {
    if (cwdsRefreshPromise) return;
    cwdsRefreshPromise = refreshSessionCwds()
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        cwdsRefreshPromise = null;
      });
  }

  async function discoverSessionCwds(): Promise<string[]> {
    if (Date.now() - cachedCwdsAt < CWDS_TTL_MS && cachedCwds.length > 0) {
      return cachedCwds;
    }
    triggerBackgroundCwdsRefresh();
    if (cachedCwds.length > 0 || (await hasPersistedWorkspaces())) {
      return cachedCwds;
    }
    await Promise.race([
      cwdsRefreshPromise ?? Promise.resolve(),
      new Promise<void>((r) => setTimeout(r, 800)),
    ]);
    return cachedCwds;
  }

  async function listSessions(): Promise<DiscoveredSessionSummary[]> {
    if (daemonHttpUrl) {
      try {
        const resp = await fetch(`${daemonHttpUrl}/internal/sessions`, {
          signal: AbortSignal.timeout(4000),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { sessions?: unknown };
          if (Array.isArray(data.sessions)) {
            return data.sessions.filter(
              (v): v is DiscoveredSessionSummary =>
                Boolean(v && typeof v === 'object' && typeof (v as { sessionId?: unknown }).sessionId === 'string'),
            );
          }
        }
      } catch {
        // Older daemon without /internal/sessions; caller falls back to disk scan
      }
      return [];
    }
    if (localBridge) {
      return localBridge.listSessions();
    }
    return [];
  }

  let embeddedEffectiveProxy = opts.effectiveProxy;
  let embeddedProxySource = opts.proxySource;

  async function queryHealth(): Promise<DaemonHealthSummary> {
    if (daemonHttpUrl) {
      try {
        const resp = await fetch(`${daemonHttpUrl}/healthz`, {
          signal: AbortSignal.timeout(2000),
        });
        if (resp.ok) {
          const data = (await resp.json()) as {
            ok?: boolean;
            agentPid?: number | null;
            agentStartedAtMs?: number | null;
            proxy?: string;
            proxySource?: string;
            version?: string;
            commit?: string;
            buildDate?: string;
          };
          return {
            reachable: Boolean(data.ok),
            agentPid: typeof data.agentPid === 'number' ? data.agentPid : null,
            agentStartedAtMs:
              typeof data.agentStartedAtMs === 'number' ? data.agentStartedAtMs : null,
            proxy: data.proxy,
            proxySource: data.proxySource,
            version: typeof data.version === 'string' ? data.version : undefined,
            commit: typeof data.commit === 'string' ? data.commit : undefined,
            buildDate: typeof data.buildDate === 'string' ? data.buildDate : undefined,
          };
        }
      } catch {
        return { reachable: false, agentPid: null };
      }
      return { reachable: false, agentPid: null };
    }
    return {
      reachable: true,
      agentPid: localBridge?.getAgentPid() ?? null,
      agentStartedAtMs: localBridge?.getAgentStartedAtMs() ?? null,
      proxy: embeddedEffectiveProxy,
      proxySource: embeddedProxySource,
      version: opts.buildInfo.version,
      commit: opts.buildInfo.commit,
      buildDate: opts.buildInfo.buildDate,
    };
  }

  async function queryActiveSessionState(): Promise<ActiveSessionState> {
    if (daemonHttpUrl) {
      try {
        const resp = await fetch(`${daemonHttpUrl}/internal/active-sessions`, {
          signal: AbortSignal.timeout(2000),
        });
        if (resp.ok) {
          const data = (await resp.json()) as {
            agentPid?: unknown;
            agentStartedAtMs?: unknown;
            sessionIds?: unknown;
            pendingPermissionSessionIds?: unknown;
            touchedSessionIds?: unknown;
            trackedTasks?: unknown;
            dismissedSchedules?: unknown;
            dismissedSubagents?: unknown;
          };
          return {
            agentPid: typeof data.agentPid === 'number' ? data.agentPid : null,
            agentStartedAtMs:
              typeof data.agentStartedAtMs === 'number' ? data.agentStartedAtMs : null,
            activePromptIds: Array.isArray(data.sessionIds)
              ? data.sessionIds.filter((v): v is string => typeof v === 'string')
              : [],
            pendingPermissionIds: Array.isArray(data.pendingPermissionSessionIds)
              ? data.pendingPermissionSessionIds.filter((v): v is string => typeof v === 'string')
              : [],
            ...(Array.isArray(data.touchedSessionIds)
              ? {
                  touchedSessionIds: data.touchedSessionIds.filter(
                    (v): v is string => typeof v === 'string',
                  ),
                }
              : {}),
            ...(Array.isArray(data.trackedTasks)
              ? { trackedTasks: data.trackedTasks as TrackedAcpTask[] }
              : {}),
            ...(Array.isArray(data.dismissedSchedules)
              ? {
                  dismissedSchedules: data.dismissedSchedules.filter(
                    (v): v is string => typeof v === 'string',
                  ),
                }
              : {}),
            ...(Array.isArray(data.dismissedSubagents)
              ? {
                  dismissedSubagents: data.dismissedSubagents.filter(
                    (v): v is string => typeof v === 'string',
                  ),
                }
              : {}),
          };
        }
      } catch {
        return {
          agentPid: null,
          agentStartedAtMs: null,
          activePromptIds: [],
          pendingPermissionIds: [],
        };
      }
      return {
        agentPid: null,
        agentStartedAtMs: null,
        activePromptIds: [],
        pendingPermissionIds: [],
      };
    }
    return {
      agentPid: localBridge?.getAgentPid() ?? null,
      agentStartedAtMs: localBridge?.getAgentStartedAtMs() ?? null,
      activePromptIds: localBridge?.getActivePromptSessionIds() ?? [],
      pendingPermissionIds: localBridge?.getPendingPermissionSessionIds() ?? [],
      touchedSessionIds: localBridge?.getTouchedSessionIds() ?? [],
      trackedTasks: localBridge?.getTrackedTasks() ?? [],
      dismissedSchedules: localBridge?.getDismissedSchedules() ?? [],
      dismissedSubagents: localBridge?.getDismissedSubagents() ?? [],
    };
  }

  function notifyActivityRefresh(removedTask?: { sessionId: string; taskId: string }): void {
    if (daemonHttpUrl) {
      void fetch(`${daemonHttpUrl}/internal/refresh-activity`, {
        method: 'POST',
        ...(removedTask
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(removedTask),
            }
          : {}),
        signal: AbortSignal.timeout(1500),
      }).catch(() => {});
      return;
    }
    if (removedTask) {
      localBridge?.removeTrackedTask(removedTask.sessionId, removedTask.taskId);
    }
    localBridge?.triggerActivityRefresh(true);
  }

  async function notifyDismissSubagent(sessionId: string, subagentId: string): Promise<void> {
    if (daemonHttpUrl) {
      try {
        await fetch(`${daemonHttpUrl}/internal/dismiss-subagent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, subagentId }),
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        // Best-effort sync
      }
      return;
    }
    localBridge?.dismissSubagent(sessionId, subagentId);
    localBridge?.triggerActivityRefresh(true);
  }

  async function notifyDismissSchedule(sessionId: string, taskId: string): Promise<void> {
    if (daemonHttpUrl) {
      try {
        await fetch(`${daemonHttpUrl}/internal/dismiss-schedule`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, taskId }),
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        // Best-effort sync
      }
      return;
    }
    localBridge?.dismissSchedule(sessionId, taskId);
    localBridge?.triggerActivityRefresh(true);
  }

  async function reloadAgent(patch?: {
    agyBin?: string;
    proxy?: string;
    noProxy?: string;
  }): Promise<boolean> {
    const explicitBin = opts.agyBinOption?.trim();
    if (explicitBin) {
      opts.setAgyBin(resolveAgyBinary(explicitBin));
    } else if (patch?.agyBin?.trim()) {
      opts.setAgyBin(resolveAgyBinary(patch.agyBin.trim()));
    } else {
      const latestCfg = await loadAgyWebConfig();
      opts.setAgyBin(resolveAgyBinary(latestCfg.agyBin));
    }
    if (daemonHttpUrl) {
      try {
        const res = await fetch(`${daemonHttpUrl}/internal/reload-agent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(patch?.proxy !== undefined ? { proxy: patch.proxy } : {}),
            ...(patch?.noProxy !== undefined ? { noProxy: patch.noProxy } : {}),
          }),
          signal: AbortSignal.timeout(5000),
        });
        return res.ok;
      } catch {
        return false;
      }
    }
    const latestCfg = await loadAgyWebConfig();
    const latestProxy = getEffectiveProxySummary(latestCfg, opts.proxyOption);
    const nextProxy = opts.proxyOption?.trim()
      ? latestProxy.effectiveProxy || undefined
      : patch?.proxy !== undefined
        ? patch.proxy || undefined
        : latestProxy.effectiveProxy || undefined;
    embeddedEffectiveProxy = nextProxy ?? '';
    embeddedProxySource = opts.proxyOption?.trim()
      ? 'cli'
      : nextProxy
        ? latestProxy.source
        : 'none';
    localBridge?.reloadAgent({
      command: opts.getAgyBin(),
      proxy: nextProxy,
      noProxy: opts.noProxyOption ?? patch?.noProxy ?? latestProxy.noProxy,
    });
    return true;
  }

  return {
    queryHealth,
    queryActiveSessionState,
    discoverSessionCwds,
    listSessions,
    triggerBackgroundCwdsRefresh,
    notifyActivityRefresh,
    notifyDismissSubagent,
    notifyDismissSchedule,
    reloadAgent,
  };
}

export interface ApiRouteContext {
  serviceName: string;
  mode: 'proxy' | 'embedded';
  buildInfo: BuildInfo;
  defaultCwd: string;
  getApiBaseUrl?(): string;
  getAgyBin(): string;
  setAgyBin(path: string): void;
  agyBinOption?: string;
  proxyOption?: string;
  noProxyOption?: string;
  extraAllowedOrigins?: ReadonlySet<string>;
  daemon: DaemonClient;
  browserBridge: BrowserBridge;
  watchPool: WorkspaceWatchPool;
  extensionZipPath: string | null;
  serveFile(
    filePath: string,
    headers: Record<string, string>,
    headOnly?: boolean,
  ): Promise<Response | null>;
}

export type RouteHandler = (
  req: Request,
  url: URL,
  remoteAddr: string,
  ctx: ApiRouteContext,
) => Promise<Response | null>;
