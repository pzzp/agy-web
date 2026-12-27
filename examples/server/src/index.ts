import { createReadStream, existsSync, watch, type FSWatcher } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { PersistentAcpBridge } from './bridge.js';
import {
  createDirectory,
  readDirectory,
  readFileContent,
  searchContent,
  searchFiles,
  watchWorkspace,
  writeFileContent,
} from './fileSystem.js';
import { listHostSkills } from './skills.js';
import {
  addServerWorkspace,
  hasPersistedWorkspaces,
  loadServerWorkspaces,
  removeServerWorkspace,
  reorderServerWorkspaces,
  saveServerWorkspaces,
} from './workspaces.js';
import {
  readAgyQuota,
  readAgySettings,
  readAgyStatus,
  SettingsConflictError,
  writeAgySettings,
} from './agySettings.js';
import {
  dismissSessionSubagent,
  inspectSessionInternalEvents,
  inspectSessionRuntime,
  inspectSessionsActivity,
  killSessionTask,
  listSessionArtifacts,
  readSessionInternalEventFullContent,
  readTaskLogTail,
  resolveTaskLogPath,
  searchSessionsTranscripts,
  type TrackedAcpTask,
} from './sessionInspector.js';
import {
  commitGitChanges,
  getGitCommitFileDiff,
  getGitCommitFiles,
  getGitDiff,
  getGitLog,
  getGitStatus,
  revertGitFile,
  stageAllGitFiles,
  stageGitFile,
  unstageAllGitFiles,
  unstageGitFile,
} from './gitService.js';
import {
  loadSessionPrefs,
  patchSessionPrefs,
  saveSessionPrefs,
  type SessionPrefPatch,
} from './sessionPrefs.js';
import {
  attachTerminalWebSocket,
  killTerminalSession,
  listAvailableShells,
  shutdownAllTerminals,
} from './terminalBridge.js';
import {
  BrowserBridge,
  BrowserBridgeError,
  isBrowserExtensionOrigin,
  isLoopbackDirectRequest,
  type BrowserBridgePollBody,
  type BrowserBridgeReplyBody,
} from './browserBridge.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PORT = parseInt(process.env.ACP_PORT ?? '31004', 10);
const HOST = process.env.ACP_HOST ?? '127.0.0.1';
const AGENT_COMMAND = process.env.ACP_AGENT ?? join(homedir(), '.local', 'bin', 'agy');
const AGENT_ARGS = (process.env.ACP_AGENT_ARGS ?? 'acp').split(' ').filter(Boolean);
const AGENT_CWD = process.env.ACP_CWD ?? homedir();
const ACP_AGENT_WS_URL = process.env.ACP_AGENT_WS_URL?.trim() || '';
const ACP_AGENT_HTTP_URL = process.env.ACP_AGENT_HTTP_URL?.trim().replace(/\/+$/, '') || '';
const STATIC_DIR = resolve(
  process.env.ACP_STATIC_DIR ?? join(__dirname, '../../demo/dist'),
);
const BROWSER_BRIDGE_ZIP = resolve(
  process.env.ACP_BROWSER_BRIDGE_ZIP ?? join(__dirname, '../../browser-bridge-extension.zip'),
);
const browserBridge = new BrowserBridge();

const MIME: Record<string, string> = {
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

const COMPRESSIBLE_STATIC_EXTS = new Set(['.js', '.css', '.html', '.json', '.svg', '.wasm']);
const gzipStaticCache = new Map<string, Buffer>();
const MAX_GZIP_STATIC_CACHE = 64;

async function serveStatic(
  req: IncomingMessage,
  pathname: string,
  res: ServerResponse,
): Promise<boolean> {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const safePath = normalize(join(STATIC_DIR, rel));
  if (safePath !== STATIC_DIR && !safePath.startsWith(STATIC_DIR + sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return true;
  }

  let target = safePath;
  let fileStat;
  try {
    fileStat = await stat(target);
    if (fileStat.isDirectory()) {
      target = join(target, 'index.html');
      fileStat = await stat(target);
    }
  } catch {
    if (extname(rel)) return false;
    target = join(STATIC_DIR, 'index.html');
    try {
      fileStat = await stat(target);
    } catch {
      return false;
    }
  }

  try {
    const ext = extname(target).toLowerCase();
    const cacheControl =
      target.includes(`${sep}assets${sep}`) &&
      /[-.][A-Za-z0-9_-]{6,}\.(js|css|woff2?|ttf|wasm)$/.test(target)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
    const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
    const useGzip =
      COMPRESSIBLE_STATIC_EXTS.has(ext) &&
      fileStat.size >= 1024 &&
      /\bgzip\b/i.test(acceptEncoding);

    let body: Buffer;
    if (useGzip) {
      const cacheKey = `${target}:${fileStat.mtimeMs}:${fileStat.size}`;
      const cached = gzipStaticCache.get(cacheKey);
      if (cached) {
        body = cached;
      } else {
        const raw = await readFile(target);
        body = gzipSync(raw, { level: 6 });
        if (gzipStaticCache.size >= MAX_GZIP_STATIC_CACHE) {
          const oldest = gzipStaticCache.keys().next().value;
          if (oldest !== undefined) gzipStaticCache.delete(oldest);
        }
        gzipStaticCache.set(cacheKey, body);
      }
    } else {
      body = await readFile(target);
    }

    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': cacheControl,
      'Content-Length': String(body.length),
      ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  } catch {
    return false;
  }
}

// Per-workspace shared SSE file watcher pool: prevents N^2 duplicate events across tabs
interface WorkspaceWatchGroup {
  clients: Set<ServerResponse>;
  unwatch: () => void;
  pendingDirs: Map<string, Set<string>>;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

const watchGroups = new Map<string, WorkspaceWatchGroup>();
const allSseClients = new Set<ServerResponse>();

function subscribeWorkspaceWatch(cwd: string, res: ServerResponse): () => void {
  let group = watchGroups.get(cwd);
  if (!group) {
    const pendingDirs = new Map<string, Set<string>>();
    const newGroup: WorkspaceWatchGroup = {
      clients: new Set(),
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
          const data = JSON.stringify({
            type: 'directory',
            cwd,
            path: dirPath,
            ...(filePath ? { filePath } : {}),
          });
          const frame = `data: ${data}\n\n`;
          for (const client of newGroup.clients) {
            if (client.destroyed || client.writableEnded) {
              newGroup.clients.delete(client);
              allSseClients.delete(client);
              continue;
            }
            try {
              client.write(frame);
            } catch {
              newGroup.clients.delete(client);
              allSseClients.delete(client);
            }
          }
        }
      }
    };
    newGroup.unwatch = watchWorkspace({
      cwd,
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
    watchGroups.set(cwd, group);
  }

  group.clients.add(res);
  allSseClients.add(res);

  const heartbeat = setInterval(() => {
    if (res.destroyed || res.writableEnded) {
      clearInterval(heartbeat);
      return;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
    }
  }, 25_000);

  return () => {
    clearInterval(heartbeat);
    allSseClients.delete(res);
    const g = watchGroups.get(cwd);
    if (!g) return;
    g.clients.delete(res);
    if (g.clients.size === 0) {
      if (g.flushTimer) clearTimeout(g.flushTimer);
      g.unwatch();
      watchGroups.delete(cwd);
    }
  };
}

// When ACP_AGENT_WS_URL is configured, `acp-server` acts as a thin HTTP/WS
// gateway in front of the standalone `acp-agent` daemon so web/API restarts
// never terminate the running `agy acp` child process. Without it, fall back
// to an embedded PersistentAcpBridge for standalone local dev.
const localBridge = ACP_AGENT_WS_URL
  ? null
  : new PersistentAcpBridge({
      command: AGENT_COMMAND,
      args: AGENT_ARGS,
      cwd: AGENT_CWD,
    });

function rawDataToString(raw: RawData): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf-8');
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(raw);
  return Buffer.concat(raw).toString('utf-8');
}

function closeSafe(ws: WebSocket, code?: number, reason?: Buffer | string): void {
  if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
  if (ws.readyState === WebSocket.CONNECTING) {
    ws.terminate();
    return;
  }
  const validCode =
    typeof code === 'number' &&
    ((code >= 1000 && code <= 1003) ||
      (code >= 1007 && code <= 1014) ||
      (code >= 3000 && code <= 4999));
  if (validCode) {
    ws.close(code, typeof reason === 'string' ? reason : reason?.toString('utf-8'));
  } else {
    ws.close();
  }
}

function proxyWebSocket(clientWs: WebSocket, upstreamUrl: string, remote: string): void {
  const upstream = new WebSocket(upstreamUrl);
  const pendingFromClient: string[] = [];

  attachWsHeartbeat(clientWs);
  attachWsHeartbeat(upstream);

  clientWs.on('message', (raw) => {
    const text = rawDataToString(raw);
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(text);
    } else if (upstream.readyState === WebSocket.CONNECTING) {
      pendingFromClient.push(text);
    }
  });

  upstream.on('open', () => {
    for (const msg of pendingFromClient) {
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(msg);
      }
    }
    pendingFromClient.length = 0;
  });

  upstream.on('message', (raw) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(rawDataToString(raw));
    }
  });

  upstream.on('close', (code, reason) => {
    closeSafe(clientWs, code, reason);
  });

  upstream.on('error', (err) => {
    console.warn(`[acp-server] upstream ws error (${remote}): ${err.message}`);
    closeSafe(clientWs, 1011, 'Upstream ACP agent unavailable');
  });

  clientWs.on('close', (code, reason) => {
    closeSafe(upstream, code, reason);
  });

  clientWs.on('error', () => {
    upstream.terminate();
  });
}

const DISCOVERED_CWDS_TTL_MS = 30_000;
let cachedDiscoveredCwds: string[] = [];
let cachedDiscoveredCwdsAt = 0;
let discoveredCwdsInFlight: Promise<string[]> | null = null;

async function fetchSessionCwdsFresh(timeoutMs: number): Promise<string[]> {
  if (ACP_AGENT_HTTP_URL) {
    try {
      const resp = await fetch(`${ACP_AGENT_HTTP_URL}/internal/session-cwds`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) return [];
      const data = (await resp.json()) as { cwds?: unknown };
      return Array.isArray(data.cwds)
        ? data.cwds.filter((v): v is string => typeof v === 'string')
        : [];
    } catch (err) {
      console.warn('[acp-server] failed to query acp-agent session-cwds:', err);
      return [];
    }
  }
  return localBridge ? localBridge.discoverSessionCwds() : [];
}

function refreshDiscoveredCwds(timeoutMs = 8000): Promise<string[]> {
  if (!discoveredCwdsInFlight) {
    discoveredCwdsInFlight = fetchSessionCwdsFresh(timeoutMs)
      .then((cwds) => {
        if (cwds.length > 0 || cachedDiscoveredCwdsAt === 0) {
          cachedDiscoveredCwds = cwds;
        }
        cachedDiscoveredCwdsAt = Date.now();
        return cachedDiscoveredCwds;
      })
      .finally(() => {
        discoveredCwdsInFlight = null;
      });
  }
  return discoveredCwdsInFlight;
}

async function discoverSessionCwds(): Promise<string[]> {
  const now = Date.now();
  // Return cached CWDs immediately so page reloads never stall waiting on
  // `session/list` when the agent is busy; refresh stale entries in background.
  if (cachedDiscoveredCwdsAt > 0 || (await hasPersistedWorkspaces())) {
    if (cachedDiscoveredCwdsAt === 0 || now - cachedDiscoveredCwdsAt > DISCOVERED_CWDS_TTL_MS) {
      void refreshDiscoveredCwds();
    }
    return cachedDiscoveredCwds;
  }
  // Cold start without persisted workspaces: wait briefly then fall back.
  const pending = refreshDiscoveredCwds();
  return Promise.race([
    pending,
    new Promise<string[]>((resolve) => setTimeout(() => resolve(cachedDiscoveredCwds), 1500)),
  ]);
}

async function queryActiveSessionState(): Promise<{
  agentPid: number | null;
  agentStartedAtMs: number | null;
  activePromptIds: string[];
  pendingPermissionIds: string[];
  touchedSessionIds?: string[];
  trackedTasks?: TrackedAcpTask[];
}> {
  if (ACP_AGENT_HTTP_URL) {
    try {
      const resp = await fetch(`${ACP_AGENT_HTTP_URL}/internal/active-sessions`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!resp.ok) {
        return {
          agentPid: null,
          agentStartedAtMs: null,
          activePromptIds: [],
          pendingPermissionIds: [],
        };
      }
      const data = (await resp.json()) as {
        agentPid?: unknown;
        agentStartedAtMs?: unknown;
        sessionIds?: unknown;
        pendingPermissionSessionIds?: unknown;
        touchedSessionIds?: unknown;
        trackedTasks?: unknown;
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
      };
    } catch {
      return {
        agentPid: null,
        agentStartedAtMs: null,
        activePromptIds: [],
        pendingPermissionIds: [],
      };
    }
  }
  return {
    agentPid: localBridge ? localBridge.getAgentPid() : null,
    agentStartedAtMs: localBridge ? localBridge.getAgentStartedAtMs() : null,
    activePromptIds: localBridge ? localBridge.getActivePromptSessionIds() : [],
    pendingPermissionIds: localBridge ? localBridge.getPendingPermissionSessionIds() : [],
    touchedSessionIds: localBridge ? localBridge.getTouchedSessionIds() : [],
    trackedTasks: localBridge ? localBridge.getTrackedTasks() : [],
  };
}

function notifyDaemonActivityRefresh(removedTask?: { sessionId: string; taskId: string }): void {
  if (ACP_AGENT_HTTP_URL) {
    void fetch(`${ACP_AGENT_HTTP_URL}/internal/refresh-activity`, {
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

async function queryAgentHealth(): Promise<{ reachable: boolean; agentPid: number | null }> {
  if (ACP_AGENT_HTTP_URL) {
    try {
      const resp = await fetch(`${ACP_AGENT_HTTP_URL}/healthz`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!resp.ok) return { reachable: false, agentPid: null };
      const data = (await resp.json()) as { ok?: unknown; agentPid?: unknown };
      return {
        reachable: Boolean(data.ok),
        agentPid: typeof data.agentPid === 'number' ? data.agentPid : null,
      };
    } catch {
      return { reachable: false, agentPid: null };
    }
  }
  return {
    reachable: true,
    agentPid: localBridge?.getAgentPid() ?? null,
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const ALLOWED_ORIGINS = new Set(
  (process.env.ACP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

function normalizeHostPort(host: string, protocol: string): string {
  const lower = host.trim().toLowerCase();
  if (protocol === 'http:' && lower.endsWith(':80')) return lower.slice(0, -3);
  if (protocol === 'https:' && lower.endsWith(':443')) return lower.slice(0, -4);
  return lower;
}

function isAllowedOrigin(req: import('node:http').IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  const rawHost = req.headers['x-forwarded-host'] ?? req.headers.host;
  const expectedHost = (Array.isArray(rawHost) ? rawHost[0] : rawHost ?? '')
    .split(',')[0]
    .trim();
  if (!expectedHost) return false;
  return (
    normalizeHostPort(originUrl.host, originUrl.protocol) ===
    normalizeHostPort(expectedHost, originUrl.protocol)
  );
}

function attachWsHeartbeat(ws: WebSocket): void {
  if (ws.readyState === WebSocket.CLOSED) return;
  let isAlive = true;
  let missedPings = 0;

  const markAlive = () => {
    isAlive = true;
    missedPings = 0;
  };
  ws.on('pong', markAlive);
  ws.on('message', markAlive);

  const stop = () => {
    clearInterval(timer);
    ws.off('pong', markAlive);
    ws.off('message', markAlive);
  };

  const timer = setInterval(() => {
    if (ws.readyState === WebSocket.CLOSED) {
      stop();
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    if (!isAlive) {
      missedPings++;
      if (missedPings >= 2) {
        stop();
        ws.terminate();
        return;
      }
    }
    isAlive = false;
    try {
      ws.ping();
    } catch {
      stop();
      ws.terminate();
    }
  }, 30_000);
  timer.unref?.();

  ws.on('close', stop);
  ws.on('error', stop);
}

function readRawBody(req: import('node:http').IncomingMessage, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  const cl = Number(req.headers['content-length']);
  if (Number.isFinite(cl) && cl > maxBytes) {
    req.pause();
    return Promise.reject(new HttpError(413, 'Request body too large'));
  }
  return new Promise((resolveBuf, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBuf(Buffer.concat(chunks));
    });
    req.on('close', () => {
      if (!settled && !req.complete) {
        settled = true;
        reject(new HttpError(400, 'Request aborted'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function readJsonBody(req: import('node:http').IncomingMessage, maxBytes = 65536): Promise<unknown> {
  const cl = Number(req.headers['content-length']);
  if (Number.isFinite(cl) && cl > maxBytes) {
    req.pause();
    return Promise.reject(new HttpError(413, 'Request body too large'));
  }
  return new Promise((resolveJson, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf-8');
        resolveJson(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('close', () => {
      if (!settled && !req.complete) {
        settled = true;
        reject(new HttpError(400, 'Request aborted'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown, noStore = false): void {
  if (res.writableEnded || res.destroyed) return;
  const sock = res.socket;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...(noStore ? { 'Cache-Control': 'no-store' } : {}),
    ...(status === 413 ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify(payload));
  if (status === 413 && sock) {
    res.once('finish', () => {
      if (!sock.destroyed) sock.destroy();
    });
  }
}

function sendError(res: ServerResponse, err: unknown, fallback: string): void {
  if (err instanceof HttpError) {
    sendJson(res, err.status, { error: err.message });
    return;
  }
  const code = (err as { code?: string } | null)?.code;
  const status = code === 'ENOENT' ? 404 : code === 'EACCES' || code === 'EPERM' ? 403 : 500;
  sendJson(res, status, { error: err instanceof Error ? err.message : fallback });
}

function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    if (err instanceof URIError) {
      throw new HttpError(400, 'Malformed URL path parameter');
    }
    throw err;
  }
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const ACTIVE_CONTENT_EXTS = new Set(['.html', '.htm', '.xhtml', '.xml']);

const httpServer = createServer(async (req, res) => {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  } catch {
    sendJson(res, 400, { error: 'Malformed request URL' });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // CSRF defense for all mutating API routes: validate same-origin & non-simple Content-Type.
  if (req.method && MUTATING_METHODS.has(req.method) && url.pathname.startsWith('/api/')) {
    const isExtensionBridgeRoute =
      url.pathname === '/api/browser-bridge/poll' ||
      url.pathname === '/api/browser-bridge/reply';
    const originAllowed =
      isAllowedOrigin(req) ||
      (isExtensionBridgeRoute && isBrowserExtensionOrigin(req.headers.origin));
    if (!originAllowed) {
      sendJson(res, 403, { error: 'Forbidden origin' });
      return;
    }
    const contentType = (req.headers['content-type'] ?? '').toLowerCase();
    if (url.pathname === '/api/upload') {
      if (!contentType.startsWith('application/octet-stream')) {
        sendJson(res, 415, { error: 'Expected Content-Type: application/octet-stream' });
        return;
      }
    } else if (!contentType.startsWith('application/json')) {
      sendJson(res, 415, { error: 'Expected Content-Type: application/json' });
      return;
    }
  }

  // GET /api/browser-bridge/status — bridge connection state and extension policy
  if (url.pathname === '/api/browser-bridge/status' && req.method === 'GET') {
    sendJson(res, 200, browserBridge.getStatus(), true);
    return;
  }

  // GET /api/browser-bridge/extension.zip — downloadable Chrome/Edge MV3 extension bundle
  if (
    url.pathname === '/api/browser-bridge/extension.zip' &&
    (req.method === 'GET' || req.method === 'HEAD')
  ) {
    try {
      const st = await stat(BROWSER_BRIDGE_ZIP);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': String(st.size),
        'Content-Disposition': 'attachment; filename="acp-browser-bridge-extension.zip"',
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(BROWSER_BRIDGE_ZIP);
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
    } catch {
      sendJson(res, 404, { error: 'Browser bridge extension package not built' });
    }
    return;
  }

  // POST /api/browser-bridge/poll — extension long-poll channel
  if (url.pathname === '/api/browser-bridge/poll' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as BrowserBridgePollBody;
      browserBridge.handlePoll(req, res, body);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : 'Invalid poll body' });
    }
    return;
  }

  // POST /api/browser-bridge/reply — extension RPC response channel
  if (url.pathname === '/api/browser-bridge/reply' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req, 8 * 1024 * 1024)) ?? {}) as BrowserBridgeReplyBody;
      const result = browserBridge.handleReply(body);
      sendJson(res, 200, { ok: true, ...result }, true);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : 'Invalid reply body' });
    }
    return;
  }

  // POST /api/browser-bridge/read-page, /fetch & /page-actions — loopback-only local agent RPC
  if (
    (url.pathname === '/api/browser-bridge/read-page' ||
      url.pathname === '/api/browser-bridge/fetch' ||
      url.pathname === '/api/browser-bridge/page-actions') &&
    req.method === 'POST'
  ) {
    if (!isLoopbackDirectRequest(req)) {
      sendJson(res, 403, { error: 'Browser bridge RPC is restricted to local loopback callers' });
      return;
    }
    const action = url.pathname.endsWith('/read-page')
      ? 'read-page'
      : url.pathname.endsWith('/page-actions')
        ? 'page-actions'
        : 'fetch';
    try {
      const body = ((await readJsonBody(req, 2 * 1024 * 1024)) ?? {}) as Record<string, unknown>;
      const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
      let parsedTarget: URL;
      try {
        parsedTarget = new URL(targetUrl);
      } catch {
        sendJson(res, 400, { error: 'Missing or invalid url' });
        return;
      }
      if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
        sendJson(res, 400, { error: 'Only http/https URLs are supported' });
        return;
      }
      const timeoutMs =
        typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
          ? body.timeoutMs
          : action === 'fetch'
            ? 30_000
            : 60_000;
      const result = await browserBridge.request(action, { ...body, url: parsedTarget.toString() }, timeoutMs);
      sendJson(res, 200, { ok: true, result }, true);
    } catch (err) {
      if (err instanceof BrowserBridgeError) {
        sendJson(res, err.status, { ok: false, code: err.code, error: err.message }, true);
      } else {
        const status = err instanceof HttpError ? err.status : 500;
        sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : 'Bridge request failed' }, true);
      }
    }
    return;
  }

  // GET /api/health — gateway + upstream acp-agent readiness
  if (url.pathname === '/api/health' && req.method === 'GET') {
    const agent = await queryAgentHealth();
    sendJson(
      res,
      200,
      {
        ok: true,
        mode: ACP_AGENT_WS_URL ? 'proxy' : 'embedded',
        agentReachable: agent.reachable,
        agentPid: agent.agentPid,
      },
      true,
    );
    return;
  }

  // GET /api/readdir?path=/some/path[&showHidden=1]
  if (url.pathname === '/api/readdir' && req.method === 'GET') {
    const dirPath = url.searchParams.get('path');
    if (!dirPath) {
      sendJson(res, 400, { error: 'Missing path parameter' });
      return;
    }
    const showHidden = url.searchParams.get('showHidden') === '1';
    try {
      const nodes = await readDirectory(dirPath, { showHidden });
      sendJson(res, 200, nodes);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to read directory',
      });
    }
    return;
  }

  // POST /api/mkdir — create a directory on the host
  if (url.pathname === '/api/mkdir' && req.method === 'POST') {
    try {
      const body = (await readJsonBody(req)) as { path?: unknown };
      if (typeof body?.path !== 'string' || !body.path.trim()) {
        sendJson(res, 400, { error: 'Expected { path: string }' });
        return;
      }
      await createDirectory(body.path.trim());
      sendJson(res, 200, { ok: true, path: body.path.trim() });
    } catch (err) {
      sendError(res, err, 'Failed to create directory');
    }
    return;
  }

  // GET /api/watch?cwd=/some/path — SSE stream for file change events
  if (url.pathname === '/api/watch' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    if (!cwd) {
      sendJson(res, 400, { error: 'Missing cwd parameter' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const unsubscribe = subscribeWorkspaceWatch(cwd, res);
    req.on('close', unsubscribe);
    return;
  }

  // GET /api/readfile?path=/some/file
  if (url.pathname === '/api/readfile' && req.method === 'GET') {
    const filePath = url.searchParams.get('path');
    if (!filePath) {
      sendJson(res, 400, { error: 'Missing path parameter' });
      return;
    }
    try {
      const content = await readFileContent(filePath);
      sendJson(res, 200, { content });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to read file',
      });
    }
    return;
  }

  // PUT /api/writefile — save edited text file content
  if (url.pathname === '/api/writefile' && req.method === 'PUT') {
    try {
      const body = (await readJsonBody(req, 10 * 1024 * 1024)) as {
        path?: unknown;
        content?: unknown;
      };
      if (typeof body?.path !== 'string' || !body.path.trim() || typeof body?.content !== 'string') {
        sendJson(res, 400, { error: 'Expected { path: string, content: string }' });
        return;
      }
      await writeFileContent(body.path, body.content);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendError(res, err, 'Failed to write file');
    }
    return;
  }

  // GET /api/download?path=/some/file[&download=1] — streaming raw preview or download
  if (url.pathname === '/api/download' && req.method === 'GET') {
    const filePath = url.searchParams.get('path');
    if (!filePath) {
      sendJson(res, 400, { error: 'Missing path parameter' });
      return;
    }
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        sendJson(res, 400, { error: 'Path is not a file' });
        return;
      }
      const ext = extname(filePath).toLowerCase();
      const forceDownload = url.searchParams.get('download') === '1' || ACTIVE_CONTENT_EXTS.has(ext);
      const csp =
        ext === '.pdf'
          ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
          : "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
      const headers: Record<string, string | number> = {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      };
      if (forceDownload) {
        const fname = encodeURIComponent(basename(filePath));
        headers['Content-Disposition'] = `attachment; filename*=UTF-8''${fname}`;
      }
      res.writeHead(200, headers);
      const stream = createReadStream(filePath);
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
    } catch (err) {
      sendError(res, err, 'Failed to download file');
    }
    return;
  }

  // POST /api/upload?dir=/some/dir&name=foo.png — upload raw file into directory
  if (url.pathname === '/api/upload' && req.method === 'POST') {
    const dir = url.searchParams.get('dir');
    const name = url.searchParams.get('name');
    if (!dir || !name) {
      sendJson(res, 400, { error: 'Missing dir or name parameter' });
      return;
    }
    try {
      const safeName = basename(name);
      if (!safeName || safeName === '.' || safeName === '..') {
        sendJson(res, 400, { error: 'Invalid file name' });
        return;
      }
      const raw = await readRawBody(req, 25 * 1024 * 1024);
      await mkdir(dir, { recursive: true });
      const dest = join(dir, safeName);
      await writeFile(dest, raw);
      sendJson(res, 200, { ok: true, path: dest, size: raw.length });
    } catch (err) {
      sendError(res, err, 'Failed to upload file');
    }
    return;
  }

  // GET /api/search-files?cwd=/some/dir&q=foo — fuzzy workspace file search
  if (url.pathname === '/api/search-files' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    const q = url.searchParams.get('q') ?? '';
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') ?? '40', 10) || 40));
    if (!cwd) {
      sendJson(res, 400, { error: 'Missing cwd parameter' });
      return;
    }
    try {
      const entries = await searchFiles(cwd, q, limit);
      sendJson(res, 200, { entries }, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to search files',
      });
    }
    return;
  }

  // GET /api/search-content?cwd=/some/dir&q=foo[&caseSensitive=1&regex=1&glob=*.ts]
  if (url.pathname === '/api/search-content' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    const q = url.searchParams.get('q') ?? '';
    if (!cwd) {
      sendJson(res, 400, { error: 'Missing cwd parameter' });
      return;
    }
    try {
      const result = await searchContent(cwd, q, {
        caseSensitive: url.searchParams.get('caseSensitive') === '1',
        regex: url.searchParams.get('regex') === '1',
        glob: url.searchParams.get('glob') ?? undefined,
        limit: parseInt(url.searchParams.get('limit') ?? '100', 10) || 100,
      });
      sendJson(res, 200, result, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to search content',
      });
    }
    return;
  }

  // GET /api/git/status?cwd=/some/dir
  if (url.pathname === '/api/git/status' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    if (!cwd) {
      sendJson(res, 400, { error: 'Missing cwd parameter' });
      return;
    }
    try {
      const status = await getGitStatus(cwd);
      sendJson(res, 200, status, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to get git status',
      });
    }
    return;
  }

  // GET /api/git/diff?cwd=/some/dir&path=rel/path[&scope=all|staged|unstaged]
  if (url.pathname === '/api/git/diff' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    const relPath = url.searchParams.get('path');
    const rawScope = url.searchParams.get('scope');
    const scope = rawScope === 'staged' || rawScope === 'unstaged' ? rawScope : 'all';
    if (!cwd || !relPath) {
      sendJson(res, 400, { error: 'Missing cwd or path parameter' });
      return;
    }
    try {
      const diff = await getGitDiff(cwd, relPath, scope);
      sendJson(res, 200, diff, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load git diff',
      });
    }
    return;
  }

  // POST /api/git/stage, /api/git/unstage, /api/git/revert
  if (
    (url.pathname === '/api/git/stage' ||
      url.pathname === '/api/git/unstage' ||
      url.pathname === '/api/git/revert') &&
    req.method === 'POST'
  ) {
    try {
      const body = (await readJsonBody(req)) as { cwd?: unknown; path?: unknown };
      if (typeof body?.cwd !== 'string' || typeof body?.path !== 'string') {
        sendJson(res, 400, { error: 'Expected { cwd: string, path: string }' });
        return;
      }
      if (url.pathname === '/api/git/stage') {
        await stageGitFile(body.cwd, body.path);
      } else if (url.pathname === '/api/git/unstage') {
        await unstageGitFile(body.cwd, body.path);
      } else {
        await revertGitFile(body.cwd, body.path);
      }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendError(res, err, 'Git file operation failed');
    }
    return;
  }

  // POST /api/git/stage-all, /api/git/unstage-all
  if (
    (url.pathname === '/api/git/stage-all' || url.pathname === '/api/git/unstage-all') &&
    req.method === 'POST'
  ) {
    try {
      const body = (await readJsonBody(req)) as { cwd?: unknown };
      if (typeof body?.cwd !== 'string') {
        sendJson(res, 400, { error: 'Expected { cwd: string }' });
        return;
      }
      if (url.pathname === '/api/git/stage-all') {
        await stageAllGitFiles(body.cwd);
      } else {
        await unstageAllGitFiles(body.cwd);
      }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendError(res, err, 'Git batch operation failed');
    }
    return;
  }

  // POST /api/git/commit
  if (url.pathname === '/api/git/commit' && req.method === 'POST') {
    try {
      const body = (await readJsonBody(req)) as { cwd?: unknown; message?: unknown };
      if (typeof body?.cwd !== 'string' || typeof body?.message !== 'string') {
        sendJson(res, 400, { error: 'Expected { cwd: string, message: string }' });
        return;
      }
      const result = await commitGitChanges(body.cwd, body.message);
      sendJson(res, 200, result);
    } catch (err) {
      sendError(res, err, 'Git commit failed');
    }
    return;
  }

  // GET /api/git/log?cwd=/some/dir[&limit=20]
  if (url.pathname === '/api/git/log' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    const limit = parseInt(url.searchParams.get('limit') ?? '20', 10) || 20;
    if (!cwd) {
      sendJson(res, 400, { error: 'Missing cwd parameter' });
      return;
    }
    try {
      const commits = await getGitLog(cwd, limit);
      sendJson(res, 200, { commits }, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load git log',
      });
    }
    return;
  }

  // GET /api/git/commit-files?cwd=/some/dir&hash=<sha>
  if (url.pathname === '/api/git/commit-files' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    const hash = url.searchParams.get('hash');
    if (!cwd || !hash) {
      sendJson(res, 400, { error: 'Missing cwd or hash parameter' });
      return;
    }
    try {
      const files = await getGitCommitFiles(cwd, hash);
      sendJson(res, 200, { files }, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load commit files',
      });
    }
    return;
  }

  // GET /api/git/commit-diff?cwd=/some/dir&hash=<sha>&path=rel/path
  if (url.pathname === '/api/git/commit-diff' && req.method === 'GET') {
    const cwd = url.searchParams.get('cwd');
    const hash = url.searchParams.get('hash');
    const relPath = url.searchParams.get('path');
    if (!cwd || !hash || !relPath) {
      sendJson(res, 400, { error: 'Missing cwd, hash, or path parameter' });
      return;
    }
    try {
      const diff = await getGitCommitFileDiff(cwd, hash, relPath);
      sendJson(res, 200, diff, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load commit diff',
      });
    }
    return;
  }

  // GET /api/terminal/shells — list available interactive shells on the host
  if (url.pathname === '/api/terminal/shells' && req.method === 'GET') {
    try {
      const shells = await listAvailableShells();
      sendJson(res, 200, shells, true);
    } catch (err) {
      sendError(res, err, 'Failed to list shells');
    }
    return;
  }

  // POST /api/terminal/kill — explicitly terminate a persistent terminal session
  if (url.pathname === '/api/terminal/kill' && req.method === 'POST') {
    try {
      const body = (await readJsonBody(req)) as { id?: unknown };
      if (typeof body?.id !== 'string' || !body.id.trim()) {
        sendJson(res, 400, { error: 'Expected { id: string }' });
        return;
      }
      const ok = killTerminalSession(body.id.trim());
      sendJson(res, 200, { ok });
    } catch (err) {
      sendError(res, err, 'Failed to kill terminal');
    }
    return;
  }

  // GET /api/session-prefs
  if (url.pathname === '/api/session-prefs' && req.method === 'GET') {
    try {
      const prefs = await loadSessionPrefs();
      sendJson(res, 200, prefs, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load session preferences',
      });
    }
    return;
  }

  // PUT /api/session-prefs
  if (url.pathname === '/api/session-prefs' && req.method === 'PUT') {
    try {
      const body = await readJsonBody(req, 512 * 1024);
      const saved = await saveSessionPrefs(body);
      sendJson(res, 200, saved);
    } catch (err) {
      sendError(res, err, 'Failed to save session preferences');
    }
    return;
  }

  // PATCH /api/session-prefs — serialized atomic patch
  if (url.pathname === '/api/session-prefs' && req.method === 'PATCH') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const op = body.op;
      let patch: SessionPrefPatch;
      if (op === 'reorderPinned' || op === 'reorderOrder') {
        if (!Array.isArray(body.order) || !body.order.every((v) => typeof v === 'string')) {
          sendJson(res, 400, { error: `Expected { op: "${op}", order: string[] }` });
          return;
        }
        patch = { op, order: body.order };
      } else {
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!sessionId) {
          sendJson(res, 400, { error: 'Expected non-empty sessionId' });
          return;
        }
        if (
          op === 'pin' ||
          op === 'unpin' ||
          op === 'promote' ||
          op === 'archive' ||
          op === 'unarchive'
        ) {
          patch = { op, sessionId };
        } else if (op === 'rename' && typeof body.title === 'string') {
          patch = { op: 'rename', sessionId, title: body.title };
        } else {
          sendJson(res, 400, {
            error:
              'Expected { op: "pin"|"unpin"|"reorderPinned"|"promote"|"reorderOrder"|"archive"|"unarchive"|"rename", sessionId?: string, order?: string[], title?: string }',
          });
          return;
        }
      }
      const saved = await patchSessionPrefs(patch);
      sendJson(res, 200, saved);
    } catch (err) {
      sendError(res, err, 'Failed to patch session preferences');
    }
    return;
  }

  // GET /api/skills?cwd=/a&cwd=/b (or ?cwds=/a,/b)
  if (url.pathname === '/api/skills' && req.method === 'GET') {
    const repeated = url.searchParams.getAll('cwd').map((s) => s.trim()).filter(Boolean);
    const rawCwds = url.searchParams.get('cwds') ?? '';
    const commaCwds = rawCwds.split(',').map((s) => s.trim()).filter(Boolean);
    const cwds = Array.from(new Set([...repeated, ...commaCwds]));
    try {
      const skills = await listHostSkills(cwds);
      sendJson(res, 200, { skills });
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to list skills',
      });
    }
    return;
  }

  // GET /api/workspaces
  if (url.pathname === '/api/workspaces' && req.method === 'GET') {
    try {
      const discovered = await discoverSessionCwds();
      const workspaces = await loadServerWorkspaces(discovered, AGENT_CWD);
      sendJson(res, 200, { workspaces }, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load workspaces',
      });
    }
    return;
  }

  // PUT /api/workspaces
  if (url.pathname === '/api/workspaces' && req.method === 'PUT') {
    try {
      const body = (await readJsonBody(req)) as { workspaces?: unknown };
      if (!Array.isArray(body?.workspaces)) {
        sendJson(res, 400, { error: 'Expected { workspaces: string[] }' });
        return;
      }
      const discovered = await discoverSessionCwds();
      const saved = await saveServerWorkspaces(
        body.workspaces.map((v) => String(v)),
        discovered,
        AGENT_CWD,
      );
      sendJson(res, 200, { workspaces: saved });
    } catch (err) {
      sendError(res, err, 'Failed to save workspaces');
    }
    return;
  }

  // POST /api/workspaces — atomically add a single workspace path
  if (url.pathname === '/api/workspaces' && req.method === 'POST') {
    try {
      const body = (await readJsonBody(req)) as { path?: unknown };
      if (typeof body?.path !== 'string' || !body.path.trim()) {
        sendJson(res, 400, { error: 'Expected { path: string }' });
        return;
      }
      const discovered = await discoverSessionCwds();
      const workspaces = await addServerWorkspace(body.path, discovered, AGENT_CWD);
      sendJson(res, 200, { workspaces });
    } catch (err) {
      sendError(res, err, 'Failed to add workspace');
    }
    return;
  }

  // DELETE /api/workspaces — atomically remove & dismiss a single workspace path
  if (url.pathname === '/api/workspaces' && req.method === 'DELETE') {
    try {
      const body = (await readJsonBody(req)) as { path?: unknown };
      if (typeof body?.path !== 'string' || !body.path.trim()) {
        sendJson(res, 400, { error: 'Expected { path: string }' });
        return;
      }
      const discovered = await discoverSessionCwds();
      const workspaces = await removeServerWorkspace(body.path, discovered, AGENT_CWD);
      sendJson(res, 200, { workspaces });
    } catch (err) {
      sendError(res, err, 'Failed to remove workspace');
    }
    return;
  }

  // PATCH /api/workspaces — atomically reorder workspaces without deleting concurrent additions
  if (url.pathname === '/api/workspaces' && req.method === 'PATCH') {
    try {
      const body = (await readJsonBody(req)) as { order?: unknown };
      if (!Array.isArray(body?.order)) {
        sendJson(res, 400, { error: 'Expected { order: string[] }' });
        return;
      }
      const discovered = await discoverSessionCwds();
      const workspaces = await reorderServerWorkspaces(
        body.order.map((v) => String(v)),
        discovered,
        AGENT_CWD,
      );
      sendJson(res, 200, { workspaces });
    } catch (err) {
      sendError(res, err, 'Failed to reorder workspaces');
    }
    return;
  }

  // GET /api/agy/settings
  if (url.pathname === '/api/agy/settings' && req.method === 'GET') {
    try {
      const data = await readAgySettings();
      sendJson(res, 200, data, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to read agy settings',
      });
    }
    return;
  }

  // PUT /api/agy/settings
  if (url.pathname === '/api/agy/settings' && req.method === 'PUT') {
    try {
      const body = (await readJsonBody(req)) as {
        settings?: unknown;
        expectedRevision?: unknown;
      };
      if (!body?.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
        sendJson(res, 400, { error: 'Expected { settings: object }' });
        return;
      }
      if (body.expectedRevision !== undefined && typeof body.expectedRevision !== 'string') {
        sendJson(res, 400, { error: 'Expected expectedRevision to be a string' });
        return;
      }
      const expectedRevision = body.expectedRevision;
      const data = await writeAgySettings(
        body.settings as Record<string, unknown>,
        expectedRevision,
      );
      sendJson(res, 200, data);
    } catch (err) {
      if (err instanceof SettingsConflictError) {
        sendJson(res, 409, {
          error: err.message,
          code: 'CONFLICT',
          revision: err.currentRevision,
        });
        return;
      }
      sendError(res, err, 'Failed to save agy settings');
    }
    return;
  }

  // GET /api/agy/quota
  if (url.pathname === '/api/agy/quota' && req.method === 'GET') {
    try {
      const force = url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1';
      const data = await readAgyQuota(AGENT_COMMAND, { force });
      sendJson(res, 200, data, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load agy quota',
      });
    }
    return;
  }

  // GET /api/agy/status
  if (url.pathname === '/api/agy/status' && req.method === 'GET') {
    try {
      const data = await readAgyStatus(AGENT_COMMAND);
      sendJson(res, 200, data, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load agy status',
      });
    }
    return;
  }

  // GET /api/sessions/activity?ids=id1,id2
  if (url.pathname === '/api/sessions/activity' && req.method === 'GET') {
    try {
      const rawIds = url.searchParams.get('ids') ?? '';
      const ids = rawIds.split(',').map((s) => s.trim()).filter(Boolean);
      const state = await queryActiveSessionState();
      const active = await inspectSessionsActivity(
        ids,
        new Set(state.activePromptIds),
        new Set(state.pendingPermissionIds),
        {
          agentPid: state.agentPid,
          agentStartedAtMs: state.agentStartedAtMs,
          ...(state.trackedTasks ? { trackedTasks: state.trackedTasks } : {}),
          ...(state.touchedSessionIds
            ? { touchedSessionIds: new Set(state.touchedSessionIds) }
            : {}),
        },
      );
      sendJson(res, 200, { active }, true);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to inspect sessions activity',
      });
    }
    return;
  }

  // POST /api/sessions/activity — accepts large { ids: string[] } lists without URL length limits
  if (url.pathname === '/api/sessions/activity' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req, 256 * 1024)) ?? {}) as { ids?: unknown };
      if (!Array.isArray(body.ids)) {
        sendJson(res, 400, { error: 'Expected { ids: string[] }' });
        return;
      }
      const ids = body.ids.map((s) => String(s).trim()).filter(Boolean);
      const state = await queryActiveSessionState();
      const active = await inspectSessionsActivity(
        ids,
        new Set(state.activePromptIds),
        new Set(state.pendingPermissionIds),
        {
          agentPid: state.agentPid,
          agentStartedAtMs: state.agentStartedAtMs,
          ...(state.trackedTasks ? { trackedTasks: state.trackedTasks } : {}),
          ...(state.touchedSessionIds
            ? { touchedSessionIds: new Set(state.touchedSessionIds) }
            : {}),
        },
      );
      sendJson(res, 200, { active }, true);
    } catch (err) {
      sendError(res, err, 'Failed to inspect sessions activity');
    }
    return;
  }

  // POST /api/sessions/search — full-text transcript search across sessions
  if (url.pathname === '/api/sessions/search' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req, 256 * 1024)) ?? {}) as {
        query?: unknown;
        sessionIds?: unknown;
        limit?: unknown;
      };
      const q = typeof body.query === 'string' ? body.query : '';
      const ids = Array.isArray(body.sessionIds) ? body.sessionIds.map(String) : [];
      const limit = typeof body.limit === 'number' ? body.limit : 20;
      const hits = await searchSessionsTranscripts(q, ids, limit);
      sendJson(res, 200, { hits }, true);
    } catch (err) {
      sendError(res, err, 'Failed to search sessions');
    }
    return;
  }

  // POST /api/sessions/:id/tasks/kill
  const killTaskMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/tasks\/kill$/);
  if (killTaskMatch && req.method === 'POST') {
    try {
      const sid = decodeRouteParam(killTaskMatch[1]);
      const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
      const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
      const commandLine = typeof body.commandLine === 'string' ? body.commandLine : undefined;
      if (!taskId && !commandLine) {
        sendJson(res, 400, { ok: false, error: 'Missing taskId or commandLine' });
        return;
      }
      const health = await queryAgentHealth();
      const result = await killSessionTask(sid, taskId || 'inline-command', {
        commandLine,
        preferredAgentPid: health.agentPid,
      });
      notifyDaemonActivityRefresh(taskId ? { sessionId: sid, taskId } : undefined);
      sendJson(res, 200, result, true);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to kill task',
      });
    }
    return;
  }

  // POST /api/sessions/:id/subagents/dismiss
  const dismissSubagentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/dismiss$/);
  if (dismissSubagentMatch && req.method === 'POST') {
    try {
      const sid = decodeRouteParam(dismissSubagentMatch[1]);
      const body = ((await readJsonBody(req)) ?? {}) as { subagentId?: unknown };
      const subagentId = typeof body.subagentId === 'string' ? body.subagentId.trim() : '';
      if (!subagentId) {
        sendJson(res, 400, { ok: false, error: 'Missing subagentId' });
        return;
      }
      const health = await queryAgentHealth();
      const result = await dismissSessionSubagent(sid, subagentId, health.agentPid);
      if (ACP_AGENT_HTTP_URL) {
        void fetch(`${ACP_AGENT_HTTP_URL}/internal/dismiss-subagent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sid, subagentId }),
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
      } else {
        localBridge?.triggerActivityRefresh(true);
      }
      sendJson(res, result.ok ? 200 : 400, result, true);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to dismiss subagent',
      });
    }
    return;
  }

  // GET /api/sessions/:id/artifacts — session generated artifacts & edited files
  const artifactsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts$/);
  if (artifactsMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(artifactsMatch[1]);
      const artifacts = await listSessionArtifacts(sid);
      sendJson(res, 200, { artifacts }, true);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : 'Failed to list session artifacts',
      });
    }
    return;
  }

  // GET /api/sessions/:id/events/:stepIndex
  const eventDetailMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events\/(\d+)$/);
  if (eventDetailMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(eventDetailMatch[1]);
      const stepIndex = Number.parseInt(eventDetailMatch[2], 10);
      const content = await readSessionInternalEventFullContent(sid, stepIndex);
      sendJson(res, 200, { stepIndex, content }, true);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : 'Failed to load full event content',
      });
    }
    return;
  }

  // GET /api/sessions/:id/events?cwd=...
  const eventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if (eventsMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(eventsMatch[1]);
      const cwd = url.searchParams.get('cwd') || undefined;
      const data = await inspectSessionInternalEvents(sid, cwd);
      sendJson(res, 200, data, true);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : 'Failed to inspect session internal events',
      });
    }
    return;
  }

  // GET /api/sessions/:id/tasks/tail?ids=task-1,task-2 — on-demand SSE log tail stream
  const taskTailMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/tasks\/tail$/);
  if (taskTailMatch && req.method === 'GET') {
    const sid = decodeRouteParam(taskTailMatch[1]);
    const ids = (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12);
    const validIds = ids.filter((id) => resolveTaskLogPath(sid, id) !== null);
    if (validIds.length === 0) {
      sendJson(res, 400, { error: 'Missing valid task ids' });
      return;
    }
    const firstPath = resolveTaskLogPath(sid, validIds[0])!;
    const tasksDir = dirname(firstPath);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    let watcher: FSWatcher | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let hbTimer: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    let lastJson = '';

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (hbTimer) clearInterval(hbTimer);
      watcher?.close();
      watcher = null;
    };
    req.on('close', cleanup);
    res.on('close', cleanup);

    const emit = async () => {
      if (closed) return;
      const tails: Record<string, string> = {};
      await Promise.all(
        validIds.map(async (tid) => {
          const text = await readTaskLogTail(sid, tid);
          if (text !== undefined) tails[tid] = text;
        }),
      );
      if (closed) return;
      const serialized = JSON.stringify({ tails });
      if (serialized === lastJson) return;
      lastJson = serialized;
      try {
        res.write(`data: ${serialized}\n\n`);
      } catch {
        cleanup();
      }
    };
    const scheduleEmit = () => {
      if (closed || debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void emit();
      }, 120);
    };
    void emit();
    if (existsSync(tasksDir)) {
      try {
        watcher = watch(tasksDir, () => scheduleEmit());
        watcher.on('error', () => {
          watcher?.close();
          watcher = null;
        });
      } catch {
        watcher = null;
      }
    }
    pollTimer = setInterval(() => void emit(), 1500);
    hbTimer = setInterval(() => {
      if (closed) return;
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, 25_000);
    return;
  }

  // GET /api/sessions/:id/runtime
  const runtimeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runtime$/);
  if (runtimeMatch && req.method === 'GET') {
    try {
      const sid = decodeRouteParam(runtimeMatch[1]);
      const state = await queryActiveSessionState();
      const data = await inspectSessionRuntime(sid, state.activePromptIds.includes(sid), {
        agentPid: state.agentPid,
        agentStartedAtMs: state.agentStartedAtMs,
        ...(state.trackedTasks ? { trackedTasks: state.trackedTasks } : {}),
      });
      sendJson(res, 200, data, true);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : 'Failed to inspect session runtime',
      });
    }
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (await serveStatic(req, url.pathname, res)) return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

const wss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: {
    threshold: 1024,
    zlibDeflateOptions: { level: 6 },
  },
});
const terminalWss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (req, socket, head) => {
  if (!isAllowedOrigin(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname === '/ws' || url.pathname === '/') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else if (url.pathname === '/ws/terminal') {
    terminalWss.handleUpgrade(req, socket, head, (ws) => {
      terminalWss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

terminalWss.on('connection', (ws, req) => {
  attachWsHeartbeat(ws);
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  } catch {
    ws.close(1008, 'Invalid URL');
    return;
  }
  const cwd = url.searchParams.get('cwd') ?? AGENT_CWD;
  const termId = url.searchParams.get('id') ?? undefined;
  const reset = url.searchParams.get('reset') === '1';
  const shell = url.searchParams.get('shell') ?? undefined;
  console.log(
    `[acp-server] terminal client connected (cwd=${cwd}${shell ? `, shell=${shell}` : ''}${termId ? `, id=${termId}` : ''})`,
  );
  void attachTerminalWebSocket(ws, cwd, { termId, reset, shell });
});

wss.on('connection', (ws, req) => {
  const remote = req.socket?.remoteAddress ?? 'unknown';
  console.log(`[acp-server] ws client connected: ${remote}`);
  if (ACP_AGENT_WS_URL) {
    proxyWebSocket(ws, ACP_AGENT_WS_URL, remote);
  } else {
    attachWsHeartbeat(ws);
    localBridge?.attach(ws);
  }
  ws.on('close', () => {
    console.log(`[acp-server] ws client disconnected: ${remote}`);
  });
});

httpServer.listen(PORT, HOST, () => {
  console.log(`[acp-server] HTTP + WS listening on http://${HOST}:${PORT}`);
  console.log(`[acp-server] static: ${STATIC_DIR}`);
  if (ACP_AGENT_WS_URL) {
    console.log(`[acp-server] upstream agent: ws=${ACP_AGENT_WS_URL} http=${ACP_AGENT_HTTP_URL || '(disabled)'}`);
  } else {
    console.log(`[acp-server] embedded agent: ${AGENT_COMMAND} ${AGENT_ARGS.join(' ')} (cwd=${AGENT_CWD})`);
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[acp-server] shutting down...');
  for (const client of wss.clients) {
    closeSafe(client, 1012, 'Server restarting');
  }
  for (const client of terminalWss.clients) {
    closeSafe(client, 1012, 'Server restarting');
  }
  for (const [, group] of watchGroups) {
    if (group.flushTimer) clearTimeout(group.flushTimer);
    group.unwatch();
  }
  watchGroups.clear();
  for (const client of allSseClients) {
    client.end();
  }
  allSseClients.clear();
  shutdownAllTerminals();
  browserBridge.shutdown();
  localBridge?.shutdown();
  wss.close();
  terminalWss.close();
  httpServer.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 150).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
