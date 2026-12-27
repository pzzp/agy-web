import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { PersistentAcpBridge } from '../../../examples/server/src/bridge.js';
import {
  createDirectory,
  readDirectory,
  readFileContent,
  searchContent,
  searchFiles,
  watchWorkspace,
  writeFileContent,
} from '../../../examples/server/src/fileSystem.js';
import { listHostSkills } from '../../../examples/server/src/skills.js';
import {
  addServerWorkspace,
  hasPersistedWorkspaces,
  loadServerWorkspaces,
  removeServerWorkspace,
  reorderServerWorkspaces,
  saveServerWorkspaces,
} from '../../../examples/server/src/workspaces.js';
import {
  readAgyQuota,
  readAgySettings,
  readAgyStatus,
  SettingsConflictError,
  writeAgySettings,
} from '../../../examples/server/src/agySettings.js';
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
} from '../../../examples/server/src/sessionInspector.js';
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
} from '../../../examples/server/src/gitService.js';
import {
  loadSessionPrefs,
  patchSessionPrefs,
  saveSessionPrefs,
  type SessionPrefPatch,
} from '../../../examples/server/src/sessionPrefs.js';
import {
  attachTerminalWebSocket,
  killTerminalSession,
  listAvailableShells,
  shutdownAllTerminals,
} from '../../../examples/server/src/terminalBridge.js';
import {
  BrowserBridge,
  BrowserBridgeError,
  isBrowserExtensionOrigin,
  type BrowserBridgePollBody,
  type BrowserBridgeReplyBody,
} from '../../../examples/server/src/browserBridge.js';
import {
  cancelAgyOAuthLogin,
  getAgyBootstrapStatus,
  getAgyInstallProgress,
  installAgyBinary,
  logoutAgy,
  startAgyOAuthLogin,
  submitAgyOAuthCode,
  subscribeAgyInstallProgress,
} from '../../../examples/server/src/agyBootstrap.js';
import {
  ensureLoopbackNoProxyInProcess,
  findInstalledAgyBinary,
  getAgyWebConfigPath,
  getEffectiveProxySummary,
  loadAgyWebConfig,
  resolveAgyBinary,
  updateAgyWebConfig,
  validateProxyUrl,
} from '../../../examples/server/src/agyWebConfig.js';
import { BunBridgeSocket } from './bunSocket.js';
import { EMBEDDED_ASSETS, EMBEDDED_EXTENSION_ZIP } from './embeddedAssets.js';

export interface WebServerOptions {
  host?: string;
  port?: number;
  daemonUrl?: string;
  agyBin?: string;
  agyArgs?: string[];
  cwd?: string;
  staticDir?: string;
  extensionZipPath?: string;
  proxy?: string;
  noProxy?: string;
  authToken?: string;
  noAuth?: boolean;
}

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
const ACTIVE_CONTENT_EXTS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs']);
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const AUTH_COOKIE_NAME = 'agy_web_token';

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type WebWsData =
  | {
      kind: 'acp';
      remote: string;
      adapter?: BunBridgeSocket;
      upstream?: WebSocket;
      pendingUpstream?: string[];
    }
  | {
      kind: 'terminal';
      remote: string;
      cwd: string;
      termId?: string;
      reset: boolean;
      shell?: string;
      adapter?: BunBridgeSocket;
    };

function jsonRes(data: unknown, status = 200, noStore = false): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(noStore ? { 'Cache-Control': 'no-store' } : {}),
    },
  });
}

function errorRes(err: unknown, fallback: string): Response {
  if (err instanceof HttpError) return jsonRes({ error: err.message }, err.status);
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return jsonRes({ error: 'File or directory not found' }, 404);
  if (code === 'EACCES' || code === 'EPERM') return jsonRes({ error: 'Permission denied' }, 403);
  return jsonRes({ error: err instanceof Error ? err.message : fallback }, 500);
}

function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'Malformed URI parameter');
  }
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isAllowedOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return true;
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
    if (reqHost && originUrl.host.toLowerCase() === reqHost) return true;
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

function isLoopbackDirect(req: Request, remoteAddr: string): boolean {
  if (req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || req.headers.get('origin')) {
    return false;
  }
  return remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
}

async function readJsonBody(req: Request, maxBytes = 1024 * 1024): Promise<unknown> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new HttpError(413, `Request body exceeds limit (${maxBytes} bytes)`);
  }
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new HttpError(413, `Request body exceeds limit (${maxBytes} bytes)`);
  }
  if (buf.byteLength === 0) return {};
  const text = new TextDecoder().decode(buf);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

async function readRawBody(req: Request, maxBytes = 25 * 1024 * 1024): Promise<Uint8Array> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new HttpError(413, `Request body exceeds limit (${maxBytes} bytes)`);
  }
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new HttpError(413, `Request body exceeds limit (${maxBytes} bytes)`);
  }
  return buf;
}

function renderLoginHtml(errorMsg?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AGY Web — Sign In</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #111318; color: #e6e8ee; display: flex; min-height: 100vh; align-items: center; justify-content: center; }
  .card { width: 100%; max-width: 380px; background: #1a1d24; border: 1px solid #2a2f3a; border-radius: 12px; padding: 28px; box-shadow: 0 12px 32px rgba(0,0,0,0.4); }
  h1 { margin: 0 0 6px; font-size: 20px; }
  p { margin: 0 0 18px; color: #9aa3b2; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #353c4a; background: #111318; color: #fff; font-size: 14px; }
  button { margin-top: 12px; width: 100%; padding: 10px 14px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
  .err { color: #f87171; font-size: 13px; margin-bottom: 12px; }
</style>
</head>
<body>
  <form class="card" method="get" action="/__login">
    <h1>AGY Web</h1>
    <p>Unofficial Web UI for Google Antigravity</p>
    ${errorMsg ? `<div class="err">${errorMsg}</div>` : ''}
    <input name="t" type="password" placeholder="Access token" autofocus autocomplete="current-password" />
    <button type="submit">Continue</button>
  </form>
</body>
</html>`;
}

export async function runWebServer(opts: WebServerOptions = {}): Promise<void> {
  const __dirname = fileURLToPath(new URL('.', import.meta.url));
  const cfg = await loadAgyWebConfig();

  const host =
    opts.host?.trim() ||
    process.env.AGY_WEB_HOST?.trim() ||
    process.env.ACP_HOST?.trim() ||
    cfg.host ||
    '127.0.0.1';
  const port =
    opts.port ??
    (parseInt(process.env.AGY_WEB_PORT ?? process.env.ACP_PORT ?? '', 10) || cfg.port || 31004);
  const daemonHttpUrl = (
    opts.daemonUrl?.trim() ||
    process.env.AGY_WEB_DAEMON_URL?.trim() ||
    process.env.ACP_AGENT_HTTP_URL?.trim() ||
    ''
  ).replace(/\/+$/, '');
  const daemonWsUrl = daemonHttpUrl
    ? `${daemonHttpUrl.replace(/^http/i, 'ws')}/ws`
    : (process.env.ACP_AGENT_WS_URL?.trim() || '');
  let agyBin = resolveAgyBinary(opts.agyBin ?? cfg.agyBin);
  const agyArgs =
    opts.agyArgs ??
    (process.env.AGY_WEB_AGY_ARGS ?? process.env.ACP_AGENT_ARGS ?? 'acp')
      .split(' ')
      .filter(Boolean);
  const cwd =
    opts.cwd?.trim() ||
    process.env.AGY_WEB_CWD?.trim() ||
    process.env.ACP_CWD?.trim() ||
    cfg.cwd ||
    homedir();

  const proxyInfo = getEffectiveProxySummary(cfg, opts.proxy);
  const effectiveNoProxy = opts.noProxy ?? proxyInfo.noProxy;
  ensureLoopbackNoProxyInProcess(effectiveNoProxy);

  const explicitStaticDir =
    opts.staticDir?.trim() ||
    process.env.AGY_WEB_STATIC_DIR?.trim() ||
    process.env.ACP_STATIC_DIR?.trim() ||
    '';
  const staticDir = resolve(explicitStaticDir || join(__dirname, '../../../examples/demo/dist'));
  const useEmbeddedStatic = !explicitStaticDir && EMBEDDED_ASSETS.size > 0;

  const explicitExtZip =
    opts.extensionZipPath?.trim() ||
    process.env.AGY_WEB_EXTENSION_ZIP?.trim() ||
    process.env.ACP_BROWSER_BRIDGE_ZIP?.trim() ||
    '';
  const diskExtZip = resolve(
    explicitExtZip || join(__dirname, '../../../examples/browser-bridge-extension.zip'),
  );
  const useEmbeddedExtZip = !explicitExtZip && Boolean(EMBEDDED_EXTENSION_ZIP);

  // Built-in token authentication when binding non-loopback (unless --no-auth)
  let requiredAuthToken: string | null = null;
  if (!opts.noAuth && process.env.AGY_WEB_NO_AUTH !== '1') {
    const configuredToken =
      opts.authToken?.trim() ||
      process.env.AGY_WEB_AUTH_TOKEN?.trim() ||
      cfg.authToken?.trim() ||
      '';
    if (configuredToken) {
      requiredAuthToken = configuredToken;
    } else if (!LOOPBACK_HOSTS.has(host)) {
      requiredAuthToken = randomBytes(24).toString('hex');
      await updateAgyWebConfig({ authToken: requiredAuthToken });
    }
  }

  const browserBridge = new BrowserBridge();
  const localBridge = daemonWsUrl
    ? null
    : new PersistentAcpBridge({
        command: agyBin,
        args: agyArgs,
        cwd,
        proxy: proxyInfo.effectiveProxy || undefined,
        noProxy: effectiveNoProxy,
      });

  // Gzip static asset cache
  const gzipCache = new Map<string, Uint8Array>();
  const MAX_GZIP_CACHE = 64;

  async function serveStatic(req: Request, pathname: string): Promise<Response | null> {
    const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const acceptGzip = /\bgzip\b/i.test(req.headers.get('accept-encoding') ?? '');

    if (useEmbeddedStatic) {
      let key = `/${cleanRel}`;
      let embeddedPath = EMBEDDED_ASSETS.get(key);
      if (!embeddedPath && !extname(cleanRel)) {
        key = '/index.html';
        embeddedPath = EMBEDDED_ASSETS.get(key);
      }
      if (!embeddedPath) return null;

      const file = Bun.file(embeddedPath);
      const ext = extname(key).toLowerCase();
      const cacheControl =
        key.startsWith('/assets/') &&
        /[-.][A-Za-z0-9_-]{6,}\.(js|css|woff2?|ttf|wasm)$/.test(key)
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';

      const useGzip = acceptGzip && COMPRESSIBLE_STATIC_EXTS.has(ext) && file.size >= 1024;
      let body: Uint8Array;
      if (useGzip) {
        const cached = gzipCache.get(key);
        if (cached) {
          body = cached;
        } else {
          const raw = new Uint8Array(await file.arrayBuffer());
          body = new Uint8Array(gzipSync(raw, { level: 6 }));
          if (gzipCache.size >= MAX_GZIP_CACHE) {
            const oldest = gzipCache.keys().next().value;
            if (oldest !== undefined) gzipCache.delete(oldest);
          }
          gzipCache.set(key, body);
        }
      } else {
        body = new Uint8Array(await file.arrayBuffer());
      }

      return new Response(req.method === 'HEAD' ? null : body, {
        status: 200,
        headers: {
          'Content-Type': MIME[ext] ?? 'application/octet-stream',
          'Cache-Control': cacheControl,
          'Content-Length': String(body.byteLength),
          ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
        },
      });
    }

    const safePath = normalize(join(staticDir, cleanRel));
    if (safePath !== staticDir && !safePath.startsWith(staticDir + sep)) {
      return new Response('Forbidden', { status: 403 });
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
      if (extname(cleanRel)) return null;
      target = join(staticDir, 'index.html');
      try {
        fileStat = await stat(target);
      } catch {
        return null;
      }
    }

    const ext = extname(target).toLowerCase();
    const cacheControl =
      target.includes(`${sep}assets${sep}`) &&
      /[-.][A-Za-z0-9_-]{6,}\.(js|css|woff2?|ttf|wasm)$/.test(target)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
    const useGzip = acceptGzip && COMPRESSIBLE_STATIC_EXTS.has(ext) && fileStat.size >= 1024;

    let body: Uint8Array;
    if (useGzip) {
      const cacheKey = `${target}:${fileStat.mtimeMs}:${fileStat.size}`;
      const cached = gzipCache.get(cacheKey);
      if (cached) {
        body = cached;
      } else {
        const raw = await readFile(target);
        body = new Uint8Array(gzipSync(raw, { level: 6 }));
        if (gzipCache.size >= MAX_GZIP_CACHE) {
          const oldest = gzipCache.keys().next().value;
          if (oldest !== undefined) gzipCache.delete(oldest);
        }
        gzipCache.set(cacheKey, body);
      }
    } else {
      body = new Uint8Array(await readFile(target));
    }

    return new Response(req.method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': cacheControl,
        'Content-Length': String(body.byteLength),
        ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
      },
    });
  }

  // Shared SSE workspace watch pool
  interface WatchGroup {
    senders: Set<(frame: string) => void>;
    unwatch: () => void;
    pendingDirs: Map<string, Set<string>>;
    flushTimer: ReturnType<typeof setTimeout> | null;
  }
  const watchGroups = new Map<string, WatchGroup>();

  function subscribeWatch(watchCwd: string, send: (frame: string) => void): () => void {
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

  // Cached daemon session CWDs & health queries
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
      .catch(() => {})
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

  // Warm discovered session CWDs in the background right after startup so
  // subsequent requests already have the full set without blocking boot.
  triggerBackgroundCwdsRefresh();

  async function queryDaemonHealth(): Promise<{
    reachable: boolean;
    agentPid: number | null;
    agentStartedAtMs?: number | null;
    proxy?: string;
    proxySource?: string;
  }> {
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
          };
          return {
            reachable: Boolean(data.ok),
            agentPid: data.agentPid ?? null,
            agentStartedAtMs: typeof data.agentStartedAtMs === 'number' ? data.agentStartedAtMs : null,
            proxy: data.proxy,
            proxySource: data.proxySource,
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
      proxy: proxyInfo.effectiveProxy,
      proxySource: proxyInfo.source,
    };
  }

  async function queryActiveSessionState(): Promise<{
    agentPid: number | null;
    agentStartedAtMs: number | null;
    activePromptIds: string[];
    pendingPermissionIds: string[];
    touchedSessionIds?: string[];
    trackedTasks?: TrackedAcpTask[];
  }> {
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
    };
  }

  function notifyDaemonActivityRefresh(removedTask?: { sessionId: string; taskId: string }): void {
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

  async function reloadDaemonAgent(patch?: {
    agyBin?: string;
    proxy?: string;
    noProxy?: string;
  }): Promise<void> {
    if (patch?.agyBin?.trim()) {
      agyBin = patch.agyBin.trim();
    } else {
      const latestCfg = await loadAgyWebConfig();
      agyBin = resolveAgyBinary(opts.agyBin ?? latestCfg.agyBin);
    }
    if (daemonHttpUrl) {
      try {
        await fetch(`${daemonHttpUrl}/internal/reload-agent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch ?? {}),
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        // Non-fatal if daemon is temporarily unreachable
      }
      return;
    }
    const latestCfg = await loadAgyWebConfig();
    const latestProxy = getEffectiveProxySummary(latestCfg, opts.proxy);
    localBridge?.reloadAgent({
      command: agyBin,
      proxy: patch?.proxy !== undefined ? patch.proxy || undefined : latestProxy.effectiveProxy || undefined,
      noProxy: patch?.noProxy ?? opts.noProxy ?? latestProxy.noProxy,
    });
  }

  let shuttingDown = false;
  let serverRef: ReturnType<typeof Bun.serve<WebWsData>> | null = null;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[agy-web] shutting down...');
    cancelAgyOAuthLogin();
    for (const group of watchGroups.values()) {
      if (group.flushTimer) clearTimeout(group.flushTimer);
      group.unwatch();
    }
    watchGroups.clear();
    shutdownAllTerminals();
    localBridge?.shutdown();
    serverRef?.stop(true);
    process.exit(0);
  };

  function isRequestAuthenticated(req: Request, remoteAddr: string, pathname: string): boolean {
    if (!requiredAuthToken) return true;
    // Allow loopback local CLI/agent callers (e.g., browser-bridge CLI, health probes)
    if (isLoopbackDirect(req, remoteAddr)) return true;
    if (pathname === '/__login') return true;
    const cookies = parseCookies(req.headers.get('cookie'));
    if (cookies[AUTH_COOKIE_NAME] && tokensEqual(cookies[AUTH_COOKIE_NAME], requiredAuthToken)) {
      return true;
    }
    const authHeader = req.headers.get('authorization') ?? '';
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token && tokensEqual(token, requiredAuthToken)) return true;
    }
    return false;
  }

  const server = Bun.serve<WebWsData>({
    hostname: host,
    port,
    idleTimeout: 255,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const remoteAddr = srv.requestIP(req)?.address ?? '127.0.0.1';

      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204 });
      }

      // Built-in token login endpoint (active when binding non-loopback)
      if (requiredAuthToken && url.pathname === '/__login') {
        const supplied = url.searchParams.get('t')?.trim() ?? '';
        if (supplied) {
          if (tokensEqual(supplied, requiredAuthToken)) {
            const isHttps =
              url.protocol === 'https:' ||
              req.headers.get('x-forwarded-proto') === 'https';
            return new Response(null, {
              status: 302,
              headers: {
                Location: '/',
                'Set-Cookie': `${AUTH_COOKIE_NAME}=${encodeURIComponent(requiredAuthToken)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`,
              },
            });
          }
          return new Response(renderLoginHtml('Invalid access token'), {
            status: 401,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        return new Response(renderLoginHtml(), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      // Enforce token auth when enabled
      if (!isRequestAuthenticated(req, remoteAddr, url.pathname)) {
        if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) {
          return jsonRes({ error: 'Authentication required' }, 401, true);
        }
        return new Response(null, { status: 302, headers: { Location: '/__login' } });
      }

      // WebSocket upgrades
      if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        if (!isAllowedOrigin(req)) {
          return new Response('Forbidden origin', { status: 403 });
        }
        if (url.pathname === '/ws' || url.pathname === '/') {
          if (srv.upgrade(req, { data: { kind: 'acp', remote: remoteAddr } })) return undefined;
          return jsonRes({ error: 'WebSocket upgrade failed' }, 400);
        }
        if (url.pathname === '/ws/terminal') {
          const termCwd = url.searchParams.get('cwd') ?? cwd;
          const termId = url.searchParams.get('id') ?? undefined;
          const reset = url.searchParams.get('reset') === '1';
          const shell = url.searchParams.get('shell') ?? undefined;
          if (
            srv.upgrade(req, {
              data: {
                kind: 'terminal',
                remote: remoteAddr,
                cwd: termCwd,
                termId,
                reset,
                shell,
              },
            })
          ) {
            return undefined;
          }
          return jsonRes({ error: 'Terminal WebSocket upgrade failed' }, 400);
        }
        return new Response('Not found', { status: 404 });
      }

      // CSRF defense for all mutating /api/* routes
      if (MUTATING_METHODS.has(req.method) && url.pathname.startsWith('/api/')) {
        const isExtRoute =
          url.pathname === '/api/browser-bridge/poll' ||
          url.pathname === '/api/browser-bridge/reply';
        const originAllowed =
          isAllowedOrigin(req) ||
          (isExtRoute && isBrowserExtensionOrigin(req.headers.get('origin') ?? undefined));
        if (!originAllowed) {
          return jsonRes({ error: 'Forbidden origin' }, 403);
        }
        const ct = (req.headers.get('content-type') ?? '').toLowerCase();
        if (url.pathname === '/api/upload') {
          if (!ct.startsWith('application/octet-stream')) {
            return jsonRes({ error: 'Expected Content-Type: application/octet-stream' }, 415);
          }
        } else if (!ct.startsWith('application/json')) {
          return jsonRes({ error: 'Expected Content-Type: application/json' }, 415);
        }
      }

      if (url.pathname === '/internal/shutdown' && req.method === 'POST') {
        if (!isLoopbackDirect(req, remoteAddr)) {
          return jsonRes({ error: 'Loopback only' }, 403);
        }
        setTimeout(shutdown, 30);
        return jsonRes({ ok: true });
      }

      // ── AGY Bootstrap (zero-CLI binary install) & Pure-Web OAuth Auth ───────
      if (url.pathname === '/api/agy/bootstrap/status' && req.method === 'GET') {
        try {
          const latest = await loadAgyWebConfig();
          const currentBin = resolveAgyBinary(opts.agyBin ?? latest.agyBin);
          if (findInstalledAgyBinary(currentBin)) {
            agyBin = currentBin;
          }
          const status = await getAgyBootstrapStatus({
            agyBin: opts.agyBin ?? latest.agyBin,
            proxy: opts.proxy,
            noProxy: opts.noProxy,
          });
          return jsonRes(status, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to check agy bootstrap status');
        }
      }

      if (url.pathname === '/api/agy/bootstrap/install' && req.method === 'POST') {
        try {
          const body = ((await readJsonBody(req)) ?? {}) as {
            targetPath?: unknown;
            force?: unknown;
            wait?: unknown;
          };
          const targetPath =
            typeof body.targetPath === 'string' && body.targetPath.trim()
              ? body.targetPath.trim()
              : undefined;
          const force = body.force === true;
          const installPromise = installAgyBinary({
            targetPath,
            force,
            proxy: opts.proxy,
            noProxy: opts.noProxy,
          }).then(async (done) => {
            if (done.installedPath) {
              agyBin = done.installedPath;
              if (targetPath) {
                await updateAgyWebConfig({ agyBin: done.installedPath });
              }
              await reloadDaemonAgent({ agyBin: done.installedPath });
            }
            return done;
          });
          if (body.wait === true) {
            const done = await installPromise;
            return jsonRes({ ok: true, progress: done }, 200, true);
          }
          void installPromise.catch(() => {});
          return jsonRes({ ok: true, started: true, progress: getAgyInstallProgress() }, 202, true);
        } catch (err) {
          return errorRes(err, 'Failed to install agy binary');
        }
      }

      if (url.pathname === '/api/agy/bootstrap/install/events' && req.method === 'GET') {
        const encoder = new TextEncoder();
        let unsub: (() => void) | null = null;
        let hb: ReturnType<typeof setInterval> | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (payload: unknown) => {
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
              } catch {
                // Stream already closed
              }
            };
            send(getAgyInstallProgress());
            unsub = subscribeAgyInstallProgress((p) => send(p));
            hb = setInterval(() => {
              try {
                controller.enqueue(encoder.encode(': keepalive\n\n'));
              } catch {
                // Ignore closed
              }
            }, 15_000);
          },
          cancel() {
            if (unsub) unsub();
            if (hb) clearInterval(hb);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          },
        });
      }

      if (url.pathname === '/api/agy/auth/start' && req.method === 'POST') {
        try {
          const latest = await loadAgyWebConfig();
          const res = await startAgyOAuthLogin({
            agyBin: opts.agyBin ?? latest.agyBin,
            proxy: opts.proxy,
            noProxy: opts.noProxy,
          });
          return jsonRes({ ok: true, ...res }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to start agy login');
        }
      }

      if (url.pathname === '/api/agy/auth/submit' && req.method === 'POST') {
        try {
          const body = ((await readJsonBody(req)) ?? {}) as { loginId?: unknown; code?: unknown };
          const loginId = typeof body.loginId === 'string' ? body.loginId.trim() : '';
          const code = typeof body.code === 'string' ? body.code.trim() : '';
          if (!code) {
            return jsonRes({ ok: false, error: 'Missing authorization code or callback URL' }, 400);
          }
          const res = await submitAgyOAuthCode(loginId, code, {
            proxy: opts.proxy,
            noProxy: opts.noProxy,
          });
          if (res.ok) {
            await reloadDaemonAgent();
          }
          return jsonRes(res, res.ok ? 200 : 400, true);
        } catch (err) {
          return errorRes(err, 'Failed to complete agy authentication');
        }
      }

      if (url.pathname === '/api/agy/auth/cancel' && req.method === 'POST') {
        cancelAgyOAuthLogin();
        return jsonRes({ ok: true });
      }

      if (url.pathname === '/api/agy/auth/logout' && req.method === 'POST') {
        try {
          const latest = await loadAgyWebConfig();
          const res = await logoutAgy({
            agyBin: opts.agyBin ?? latest.agyBin,
            proxy: opts.proxy,
            noProxy: opts.noProxy,
          });
          await reloadDaemonAgent();
          return jsonRes(res, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to sign out');
        }
      }

      // ── AGY Web Config (proxy & web-only settings, separate from agy settings.json) ──
      if (url.pathname === '/api/agy-web/config' && req.method === 'GET') {
        const latest = await loadAgyWebConfig();
        const summary = getEffectiveProxySummary(latest, opts.proxy);
        const daemon = await queryDaemonHealth();
        return jsonRes(
          {
            path: getAgyWebConfigPath(),
            config: {
              proxy: latest.proxy ?? '',
              noProxy: latest.noProxy ?? '',
              agyBin: latest.agyBin ?? '',
              host: latest.host ?? '',
              port: latest.port ?? null,
              daemonHost: latest.daemonHost ?? '',
              daemonPort: latest.daemonPort ?? null,
              cwd: latest.cwd ?? '',
            },
            effectiveProxy: summary.effectiveProxy,
            proxySource: summary.source,
            effectiveNoProxy: summary.noProxy,
            daemonProxy: daemon.proxy ?? '',
            daemonMode: daemonWsUrl ? 'proxy' : 'embedded',
            agyBin,
          },
          200,
          true,
        );
      }

      if (url.pathname === '/api/agy-web/config' && req.method === 'PUT') {
        try {
          const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
          const patch: Record<string, string | number | null | undefined> = {};
          if ('proxy' in body) {
            const raw = typeof body.proxy === 'string' ? body.proxy.trim() : '';
            patch.proxy = raw ? validateProxyUrl(raw) : null;
          }
          if ('noProxy' in body) {
            const raw = typeof body.noProxy === 'string' ? body.noProxy.trim() : '';
            patch.noProxy = raw || null;
          }
          if ('agyBin' in body) {
            const raw = typeof body.agyBin === 'string' ? body.agyBin.trim() : '';
            patch.agyBin = raw || null;
          }
          const saved = await updateAgyWebConfig(patch);
          const summary = getEffectiveProxySummary(saved, opts.proxy);
          const daemonConfigChanged = 'proxy' in patch || 'noProxy' in patch || 'agyBin' in patch;
          const appliedLive = Boolean(body.reloadDaemon === true && daemonConfigChanged);
          if (appliedLive) {
            await reloadDaemonAgent({
              agyBin: saved.agyBin,
              proxy: summary.effectiveProxy,
              noProxy: summary.noProxy,
            });
          }
          return jsonRes(
            {
              ok: true,
              path: getAgyWebConfigPath(),
              config: {
                proxy: saved.proxy ?? '',
                noProxy: saved.noProxy ?? '',
                agyBin: saved.agyBin ?? '',
              },
              effectiveProxy: summary.effectiveProxy,
              proxySource: summary.source,
              effectiveNoProxy: summary.noProxy,
              daemonRestartRequired: daemonConfigChanged && !appliedLive,
            },
            200,
            true,
          );
        } catch (err) {
          return jsonRes(
            { error: err instanceof Error ? err.message : 'Invalid agy-web config' },
            400,
            true,
          );
        }
      }

      // ── Browser Bridge routes ───────────────────────────────────────────────
      if (url.pathname === '/api/browser-bridge/status' && req.method === 'GET') {
        return jsonRes(browserBridge.getStatus(), 200, true);
      }

      if (
        url.pathname === '/api/browser-bridge/extension.zip' &&
        (req.method === 'GET' || req.method === 'HEAD')
      ) {
        const zipPath = useEmbeddedExtZip ? EMBEDDED_EXTENSION_ZIP! : diskExtZip;
        const zipFile = Bun.file(zipPath);
        if (!(await zipFile.exists())) {
          return jsonRes({ error: 'Browser bridge extension package not built' }, 404);
        }
        return new Response(req.method === 'HEAD' ? null : zipFile, {
          status: 200,
          headers: {
            'Content-Type': 'application/zip',
            'Content-Length': String(zipFile.size),
            'Content-Disposition': 'attachment; filename="agy-web-browser-bridge-extension.zip"',
            'Cache-Control': 'no-cache',
          },
        });
      }

      if (url.pathname === '/api/browser-bridge/poll' && req.method === 'POST') {
        try {
          const body = ((await readJsonBody(req)) ?? {}) as BrowserBridgePollBody;
          const payload = await browserBridge.pollAsync(body, req.signal);
          return jsonRes(payload, 200, true);
        } catch (err) {
          return errorRes(err, 'Invalid poll body');
        }
      }

      if (url.pathname === '/api/browser-bridge/reply' && req.method === 'POST') {
        try {
          const body = ((await readJsonBody(req, 8 * 1024 * 1024)) ?? {}) as BrowserBridgeReplyBody;
          const result = browserBridge.handleReply(body);
          return jsonRes({ ok: true, ...result }, 200, true);
        } catch (err) {
          return errorRes(err, 'Invalid reply body');
        }
      }

      if (
        (url.pathname === '/api/browser-bridge/read-page' ||
          url.pathname === '/api/browser-bridge/fetch' ||
          url.pathname === '/api/browser-bridge/page-actions') &&
        req.method === 'POST'
      ) {
        if (!isLoopbackDirect(req, remoteAddr)) {
          return jsonRes(
            { error: 'Browser bridge RPC is restricted to local loopback callers' },
            403,
          );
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
            return jsonRes({ error: 'Missing or invalid url' }, 400);
          }
          if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
            return jsonRes({ error: 'Only http/https URLs are supported' }, 400);
          }
          const timeoutMs =
            typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
              ? body.timeoutMs
              : action === 'fetch'
                ? 30_000
                : 60_000;
          const result = await browserBridge.request(
            action,
            { ...body, url: parsedTarget.toString() },
            timeoutMs,
          );
          return jsonRes({ ok: true, result }, 200, true);
        } catch (err) {
          if (err instanceof BrowserBridgeError) {
            return jsonRes({ ok: false, code: err.code, error: err.message }, err.status, true);
          }
          return errorRes(err, 'Bridge request failed');
        }
      }

      // ── Health ──────────────────────────────────────────────────────────────
      if (url.pathname === '/api/health' && req.method === 'GET') {
        const daemon = await queryDaemonHealth();
        return jsonRes(
          {
            ok: true,
            service: 'agy-web',
            mode: daemonWsUrl ? 'proxy' : 'embedded',
            agentReachable: daemon.reachable,
            agentPid: daemon.agentPid,
          },
          200,
          true,
        );
      }

      // ── Filesystem routes ───────────────────────────────────────────────────
      if (url.pathname === '/api/readdir' && req.method === 'GET') {
        const dirPath = url.searchParams.get('path');
        if (!dirPath) return jsonRes({ error: 'Missing path parameter' }, 400);
        try {
          const showHidden = url.searchParams.get('showHidden') === '1';
          const entries = await readDirectory(dirPath, { showHidden });
          return jsonRes({ entries });
        } catch (err) {
          return errorRes(err, 'Failed to read directory');
        }
      }

      if (url.pathname === '/api/mkdir' && req.method === 'POST') {
        try {
          const body = (await readJsonBody(req)) as { path?: unknown };
          if (typeof body?.path !== 'string' || !body.path.trim()) {
            return jsonRes({ error: 'Missing path parameter' }, 400);
          }
          await createDirectory(body.path.trim());
          return jsonRes({ ok: true, path: body.path.trim() });
        } catch (err) {
          return errorRes(err, 'Failed to create directory');
        }
      }

      if (url.pathname === '/api/watch' && req.method === 'GET') {
        const watchCwd = url.searchParams.get('cwd');
        if (!watchCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
        const encoder = new TextEncoder();
        let cleanup: (() => void) | null = null;
        let hb: ReturnType<typeof setInterval> | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (chunk: string) => {
              controller.enqueue(encoder.encode(chunk));
            };
            send(': connected\n\n');
            cleanup = subscribeWatch(watchCwd, send);
            hb = setInterval(() => {
              try {
                send(': ping\n\n');
              } catch {
                if (hb) clearInterval(hb);
              }
            }, 25_000);
          },
          cancel() {
            if (hb) clearInterval(hb);
            cleanup?.();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      if (url.pathname === '/api/readfile' && req.method === 'GET') {
        const filePath = url.searchParams.get('path');
        if (!filePath) return jsonRes({ error: 'Missing path parameter' }, 400);
        try {
          const content = await readFileContent(filePath);
          return jsonRes({ content });
        } catch (err) {
          return errorRes(err, 'Failed to read file');
        }
      }

      if (url.pathname === '/api/writefile' && req.method === 'PUT') {
        try {
          const body = (await readJsonBody(req, 6 * 1024 * 1024)) as {
            path?: unknown;
            content?: unknown;
          };
          if (typeof body?.path !== 'string' || typeof body?.content !== 'string') {
            return jsonRes({ error: 'Expected { path: string, content: string }' }, 400);
          }
          await writeFileContent(body.path, body.content);
          return jsonRes({ ok: true });
        } catch (err) {
          return errorRes(err, 'Failed to write file');
        }
      }

      if (url.pathname === '/api/download' && req.method === 'GET') {
        const filePath = url.searchParams.get('path');
        if (!filePath) return jsonRes({ error: 'Missing path parameter' }, 400);
        try {
          const info = await stat(filePath);
          if (!info.isFile()) return jsonRes({ error: 'Path is not a file' }, 400);
          const ext = extname(filePath).toLowerCase();
          const forceDownload =
            url.searchParams.get('download') === '1' || ACTIVE_CONTENT_EXTS.has(ext);
          const csp =
            ext === '.pdf'
              ? "default-src 'none'; object-src 'self'; frame-ancestors 'self'"
              : "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";
          const headers: Record<string, string> = {
            'Content-Type': MIME[ext] ?? 'application/octet-stream',
            'Content-Length': String(info.size),
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': csp,
          };
          if (forceDownload) {
            headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(basename(filePath))}`;
          }
          return new Response(Bun.file(filePath), { status: 200, headers });
        } catch (err) {
          return errorRes(err, 'Failed to download file');
        }
      }

      if (url.pathname === '/api/upload' && req.method === 'POST') {
        const dir = url.searchParams.get('dir');
        const name = url.searchParams.get('name');
        if (!dir || !name) return jsonRes({ error: 'Missing dir or name parameter' }, 400);
        try {
          const safeName = basename(name);
          if (!safeName || safeName === '.' || safeName === '..') {
            return jsonRes({ error: 'Invalid file name' }, 400);
          }
          const raw = await readRawBody(req, 25 * 1024 * 1024);
          await mkdir(dir, { recursive: true });
          const dest = join(dir, safeName);
          await writeFile(dest, raw);
          return jsonRes({ ok: true, path: dest, size: raw.byteLength });
        } catch (err) {
          return errorRes(err, 'Failed to upload file');
        }
      }

      if (url.pathname === '/api/search-files' && req.method === 'GET') {
        const searchCwd = url.searchParams.get('cwd');
        const q = url.searchParams.get('q') ?? '';
        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') ?? '40', 10) || 40));
        if (!searchCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
        try {
          const entries = await searchFiles(searchCwd, q, limit);
          return jsonRes({ entries }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to search files');
        }
      }

      if (url.pathname === '/api/search-content' && req.method === 'GET') {
        const searchCwd = url.searchParams.get('cwd');
        const q = url.searchParams.get('q') ?? '';
        const caseSensitive = url.searchParams.get('caseSensitive') === '1';
        const regex = url.searchParams.get('regex') === '1';
        const glob = url.searchParams.get('glob') ?? undefined;
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
        if (!searchCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
        try {
          const result = await searchContent(searchCwd, q, { caseSensitive, regex, glob, limit });
          return jsonRes(result, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to search content');
        }
      }

      // ── Git routes ──────────────────────────────────────────────────────────
      if (url.pathname === '/api/git/status' && req.method === 'GET') {
        const gitCwd = url.searchParams.get('cwd');
        if (!gitCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
        try {
          return jsonRes(await getGitStatus(gitCwd), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to get git status');
        }
      }

      if (url.pathname === '/api/git/diff' && req.method === 'GET') {
        const gitCwd = url.searchParams.get('cwd');
        const filePath = url.searchParams.get('path');
        const scope = url.searchParams.get('scope') === 'staged' ? 'staged' : 'working';
        if (!gitCwd || !filePath) return jsonRes({ error: 'Missing cwd or path parameter' }, 400);
        try {
          return jsonRes(await getGitDiff(gitCwd, filePath, scope), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to get git diff');
        }
      }

      if (
        (url.pathname === '/api/git/stage' ||
          url.pathname === '/api/git/unstage' ||
          url.pathname === '/api/git/revert') &&
        req.method === 'POST'
      ) {
        try {
          const body = (await readJsonBody(req)) as { cwd?: unknown; path?: unknown };
          if (typeof body?.cwd !== 'string' || typeof body?.path !== 'string') {
            return jsonRes({ error: 'Expected { cwd: string, path: string }' }, 400);
          }
          if (url.pathname === '/api/git/stage') await stageGitFile(body.cwd, body.path);
          else if (url.pathname === '/api/git/unstage') await unstageGitFile(body.cwd, body.path);
          else await revertGitFile(body.cwd, body.path);
          return jsonRes({ ok: true });
        } catch (err) {
          return errorRes(err, 'Git operation failed');
        }
      }

      if (
        (url.pathname === '/api/git/stage-all' || url.pathname === '/api/git/unstage-all') &&
        req.method === 'POST'
      ) {
        try {
          const body = (await readJsonBody(req)) as { cwd?: unknown };
          if (typeof body?.cwd !== 'string') return jsonRes({ error: 'Expected { cwd: string }' }, 400);
          if (url.pathname === '/api/git/stage-all') await stageAllGitFiles(body.cwd);
          else await unstageAllGitFiles(body.cwd);
          return jsonRes({ ok: true });
        } catch (err) {
          return errorRes(err, 'Git operation failed');
        }
      }

      if (url.pathname === '/api/git/commit' && req.method === 'POST') {
        try {
          const body = (await readJsonBody(req)) as { cwd?: unknown; message?: unknown };
          if (typeof body?.cwd !== 'string' || typeof body?.message !== 'string') {
            return jsonRes({ error: 'Expected { cwd: string, message: string }' }, 400);
          }
          return jsonRes(await commitGitChanges(body.cwd, body.message));
        } catch (err) {
          return errorRes(err, 'Failed to commit changes');
        }
      }

      if (url.pathname === '/api/git/log' && req.method === 'GET') {
        const gitCwd = url.searchParams.get('cwd');
        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') ?? '30', 10) || 30));
        if (!gitCwd) return jsonRes({ error: 'Missing cwd parameter' }, 400);
        try {
          return jsonRes({ commits: await getGitLog(gitCwd, limit) }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to get git log');
        }
      }

      if (url.pathname === '/api/git/commit-files' && req.method === 'GET') {
        const gitCwd = url.searchParams.get('cwd');
        const sha = url.searchParams.get('sha');
        if (!gitCwd || !sha) return jsonRes({ error: 'Missing cwd or sha parameter' }, 400);
        try {
          return jsonRes({ files: await getGitCommitFiles(gitCwd, sha) }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to get commit files');
        }
      }

      if (url.pathname === '/api/git/commit-diff' && req.method === 'GET') {
        const gitCwd = url.searchParams.get('cwd');
        const sha = url.searchParams.get('sha');
        const filePath = url.searchParams.get('path');
        if (!gitCwd || !sha || !filePath) {
          return jsonRes({ error: 'Missing cwd, sha, or path parameter' }, 400);
        }
        try {
          return jsonRes(await getGitCommitFileDiff(gitCwd, sha, filePath), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to get commit diff');
        }
      }

      // ── Terminal routes ─────────────────────────────────────────────────────
      if (url.pathname === '/api/terminal/shells' && req.method === 'GET') {
        try {
          return jsonRes(await listAvailableShells(), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to list terminal shells');
        }
      }

      if (url.pathname === '/api/terminal/kill' && req.method === 'POST') {
        try {
          const body = (await readJsonBody(req)) as { id?: unknown };
          if (typeof body?.id !== 'string' || !body.id.trim()) {
            return jsonRes({ error: 'Missing id parameter' }, 400);
          }
          return jsonRes({ ok: true, killed: killTerminalSession(body.id.trim()) });
        } catch (err) {
          return errorRes(err, 'Failed to kill terminal session');
        }
      }

      // ── Session prefs, skills, workspaces ───────────────────────────────────
      if (url.pathname === '/api/session-prefs' && req.method === 'GET') {
        try {
          return jsonRes(await loadSessionPrefs(), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to load session prefs');
        }
      }

      if (url.pathname === '/api/session-prefs' && req.method === 'PUT') {
        try {
          const body = await readJsonBody(req);
          return jsonRes(await saveSessionPrefs(body));
        } catch (err) {
          return errorRes(err, 'Failed to save session prefs');
        }
      }

      if (url.pathname === '/api/session-prefs' && req.method === 'PATCH') {
        try {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const op = typeof body?.op === 'string' ? body.op : '';
          let patch: SessionPrefPatch | null = null;
          if ((op === 'reorderPinned' || op === 'reorderOrder') && Array.isArray(body.order)) {
            patch = { op, order: body.order.map(String) };
          } else if (
            (op === 'pin' || op === 'unpin' || op === 'promote' || op === 'archive' || op === 'unarchive') &&
            typeof body.sessionId === 'string'
          ) {
            patch = { op, sessionId: body.sessionId };
          } else if (op === 'rename' && typeof body.sessionId === 'string' && typeof body.title === 'string') {
            patch = { op: 'rename', sessionId: body.sessionId, title: body.title };
          }
          if (!patch) return jsonRes({ error: 'Invalid session preference patch' }, 400);
          return jsonRes(await patchSessionPrefs(patch));
        } catch (err) {
          return errorRes(err, 'Failed to patch session prefs');
        }
      }

      if (url.pathname === '/api/skills' && req.method === 'GET') {
        const repeated = url.searchParams.getAll('cwd').map((s) => s.trim()).filter(Boolean);
        const commaCwds = (url.searchParams.get('cwds') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        const cwds = Array.from(new Set([...repeated, ...commaCwds]));
        try {
          return jsonRes({ skills: await listHostSkills(cwds) });
        } catch (err) {
          return errorRes(err, 'Failed to list skills');
        }
      }

      if (url.pathname === '/api/workspaces' && req.method === 'GET') {
        try {
          const discovered = await discoverSessionCwds();
          return jsonRes({ workspaces: await loadServerWorkspaces(discovered, cwd) }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to load workspaces');
        }
      }

      if (url.pathname === '/api/workspaces' && req.method === 'PUT') {
        try {
          const body = (await readJsonBody(req)) as { workspaces?: unknown };
          if (!Array.isArray(body?.workspaces)) return jsonRes({ error: 'Expected { workspaces: string[] }' }, 400);
          const discovered = await discoverSessionCwds();
          const saved = await saveServerWorkspaces(body.workspaces.map(String), discovered, cwd);
          return jsonRes({ workspaces: saved });
        } catch (err) {
          return errorRes(err, 'Failed to save workspaces');
        }
      }

      if (url.pathname === '/api/workspaces' && req.method === 'POST') {
        try {
          const body = (await readJsonBody(req)) as { path?: unknown };
          if (typeof body?.path !== 'string' || !body.path.trim()) {
            return jsonRes({ error: 'Expected { path: string }' }, 400);
          }
          const discovered = await discoverSessionCwds();
          return jsonRes({ workspaces: await addServerWorkspace(body.path, discovered, cwd) });
        } catch (err) {
          return errorRes(err, 'Failed to add workspace');
        }
      }

      if (url.pathname === '/api/workspaces' && req.method === 'DELETE') {
        try {
          const body = (await readJsonBody(req)) as { path?: unknown };
          if (typeof body?.path !== 'string' || !body.path.trim()) {
            return jsonRes({ error: 'Expected { path: string }' }, 400);
          }
          const discovered = await discoverSessionCwds();
          return jsonRes({ workspaces: await removeServerWorkspace(body.path, discovered, cwd) });
        } catch (err) {
          return errorRes(err, 'Failed to remove workspace');
        }
      }

      if (url.pathname === '/api/workspaces' && req.method === 'PATCH') {
        try {
          const body = (await readJsonBody(req)) as { order?: unknown };
          if (!Array.isArray(body?.order)) return jsonRes({ error: 'Expected { order: string[] }' }, 400);
          const discovered = await discoverSessionCwds();
          return jsonRes({ workspaces: await reorderServerWorkspaces(body.order.map(String), discovered, cwd) });
        } catch (err) {
          return errorRes(err, 'Failed to reorder workspaces');
        }
      }

      // ── agy settings / quota / status ───────────────────────────────────────
      if (url.pathname === '/api/agy/settings' && req.method === 'GET') {
        try {
          return jsonRes(await readAgySettings(), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to read agy settings');
        }
      }

      if (url.pathname === '/api/agy/settings' && req.method === 'PUT') {
        try {
          const body = (await readJsonBody(req)) as {
            settings?: unknown;
            expectedRevision?: unknown;
          };
          if (!body?.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
            return jsonRes({ error: 'Expected { settings: object }' }, 400);
          }
          if (body.expectedRevision !== undefined && typeof body.expectedRevision !== 'string') {
            return jsonRes({ error: 'Expected expectedRevision to be a string' }, 400);
          }
          return jsonRes(
            await writeAgySettings(body.settings as Record<string, unknown>, body.expectedRevision),
          );
        } catch (err) {
          if (err instanceof SettingsConflictError) {
            return jsonRes({ error: err.message, code: 'CONFLICT', revision: err.currentRevision }, 409);
          }
          return errorRes(err, 'Failed to save agy settings');
        }
      }

      if (url.pathname === '/api/agy/quota' && req.method === 'GET') {
        try {
          const force = url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1';
          return jsonRes(await readAgyQuota(agyBin, { force }), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to load agy quota');
        }
      }

      if (url.pathname === '/api/agy/status' && req.method === 'GET') {
        try {
          return jsonRes(await readAgyStatus(agyBin), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to load agy status');
        }
      }

      // ── Sessions inspector routes ───────────────────────────────────────────
      if (url.pathname === '/api/sessions/activity' && req.method === 'GET') {
        try {
          const ids = (url.searchParams.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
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
          return jsonRes({ active }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to inspect sessions activity');
        }
      }

      if (url.pathname === '/api/sessions/activity' && req.method === 'POST') {
        try {
          const body = ((await readJsonBody(req, 256 * 1024)) ?? {}) as { ids?: unknown };
          if (!Array.isArray(body.ids)) return jsonRes({ error: 'Expected { ids: string[] }' }, 400);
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
          return jsonRes({ active }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to inspect sessions activity');
        }
      }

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
          return jsonRes({ hits: await searchSessionsTranscripts(q, ids, limit) }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to search sessions');
        }
      }

      const killTaskMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/tasks\/kill$/);
      if (killTaskMatch && req.method === 'POST') {
        try {
          const sid = decodeRouteParam(killTaskMatch[1]);
          const body = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>;
          const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
          const commandLine = typeof body.commandLine === 'string' ? body.commandLine : undefined;
          if (!taskId && !commandLine) {
            return jsonRes({ ok: false, error: 'Missing taskId or commandLine' }, 400);
          }
          const health = await queryDaemonHealth();
          const result = await killSessionTask(sid, taskId || 'inline-command', {
            commandLine,
            preferredAgentPid: health.agentPid,
          });
          notifyDaemonActivityRefresh(taskId ? { sessionId: sid, taskId } : undefined);
          return jsonRes(result, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to kill task');
        }
      }

      const dismissSubagentMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/subagents\/dismiss$/);
      if (dismissSubagentMatch && req.method === 'POST') {
        try {
          const sid = decodeRouteParam(dismissSubagentMatch[1]);
          const body = ((await readJsonBody(req)) ?? {}) as { subagentId?: unknown };
          const subagentId = typeof body.subagentId === 'string' ? body.subagentId.trim() : '';
          if (!subagentId) return jsonRes({ ok: false, error: 'Missing subagentId' }, 400);
          const health = await queryDaemonHealth();
          const result = await dismissSessionSubagent(sid, subagentId, health.agentPid);
          if (daemonHttpUrl) {
            void fetch(`${daemonHttpUrl}/internal/dismiss-subagent`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sessionId: sid, subagentId }),
              signal: AbortSignal.timeout(1500),
            }).catch(() => {});
          } else {
            localBridge?.triggerActivityRefresh(true);
          }
          return jsonRes(result, result.ok ? 200 : 400, true);
        } catch (err) {
          return errorRes(err, 'Failed to dismiss subagent');
        }
      }

      const artifactsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts$/);
      if (artifactsMatch && req.method === 'GET') {
        try {
          const sid = decodeRouteParam(artifactsMatch[1]);
          return jsonRes({ artifacts: await listSessionArtifacts(sid) }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to list session artifacts');
        }
      }

      const eventDetailMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events\/(\d+)$/);
      if (eventDetailMatch && req.method === 'GET') {
        try {
          const sid = decodeRouteParam(eventDetailMatch[1]);
          const stepIndex = Number.parseInt(eventDetailMatch[2], 10);
          const content = await readSessionInternalEventFullContent(sid, stepIndex);
          return jsonRes({ stepIndex, content }, 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to load full event content');
        }
      }

      const eventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
      if (eventsMatch && req.method === 'GET') {
        try {
          const sid = decodeRouteParam(eventsMatch[1]);
          const evCwd = url.searchParams.get('cwd') || undefined;
          return jsonRes(await inspectSessionInternalEvents(sid, evCwd), 200, true);
        } catch (err) {
          return errorRes(err, 'Failed to inspect session internal events');
        }
      }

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
          return jsonRes({ error: 'Missing valid task ids' }, 400);
        }
        const firstPath = resolveTaskLogPath(sid, validIds[0])!;
        const tasksDir = dirname(firstPath);
        const encoder = new TextEncoder();
        let watcher: FSWatcher | null = null;
        let debounceTimer: ReturnType<typeof setTimeout> | null = null;
        let pollTimer: ReturnType<typeof setInterval> | null = null;
        let hbTimer: ReturnType<typeof setInterval> | null = null;
        let closed = false;
        let lastJson = '';

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const cleanup = () => {
              if (closed) return;
              closed = true;
              if (debounceTimer) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
              }
              if (pollTimer) {
                clearInterval(pollTimer);
                pollTimer = null;
              }
              if (hbTimer) {
                clearInterval(hbTimer);
                hbTimer = null;
              }
              if (watcher) {
                try {
                  watcher.close();
                } catch {
                  // Ignore already closed
                }
                watcher = null;
              }
            };
            req.signal.addEventListener('abort', cleanup, { once: true });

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
                controller.enqueue(encoder.encode(`data: ${serialized}\n\n`));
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
            try {
              controller.enqueue(encoder.encode(': connected\n\n'));
            } catch {
              cleanup();
              return;
            }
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
            // Lightweight stat/read fallback while popover is open (torn down on close)
            pollTimer = setInterval(() => void emit(), 1500);
            hbTimer = setInterval(() => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(': ping\n\n'));
              } catch {
                cleanup();
              }
            }, 25_000);
          },
          cancel() {
            closed = true;
            if (debounceTimer) clearTimeout(debounceTimer);
            if (pollTimer) clearInterval(pollTimer);
            if (hbTimer) clearInterval(hbTimer);
            watcher?.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      }

      const runtimeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/runtime$/);
      if (runtimeMatch && req.method === 'GET') {
        try {
          const sid = decodeRouteParam(runtimeMatch[1]);
          const state = await queryActiveSessionState();
          return jsonRes(
            await inspectSessionRuntime(sid, state.activePromptIds.includes(sid), {
              agentPid: state.agentPid,
              agentStartedAtMs: state.agentStartedAtMs,
              ...(state.trackedTasks ? { trackedTasks: state.trackedTasks } : {}),
            }),
            200,
            true,
          );
        } catch (err) {
          return errorRes(err, 'Failed to inspect session runtime');
        }
      }

      // ── Static frontend assets ──────────────────────────────────────────────
      if (req.method === 'GET' || req.method === 'HEAD') {
        const staticResp = await serveStatic(req, url.pathname);
        if (staticResp) return staticResp;
      }

      return jsonRes({ error: 'Not found' }, 404);
    },
    websocket: {
      perMessageDeflate: true,
      maxPayloadLength: 64 * 1024 * 1024,
      idleTimeout: 960,
      sendPings: true,
      open(ws) {
        if (ws.data.kind === 'terminal') {
          const adapter = new BunBridgeSocket(ws);
          ws.data.adapter = adapter;
          void attachTerminalWebSocket(adapter, ws.data.cwd, {
            termId: ws.data.termId,
            reset: ws.data.reset,
            shell: ws.data.shell,
          });
          return;
        }

        if (daemonWsUrl) {
          const pending: string[] = [];
          ws.data.pendingUpstream = pending;
          const upstream = new WebSocket(daemonWsUrl);
          ws.data.upstream = upstream;
          upstream.addEventListener('open', () => {
            while (pending.length > 0 && upstream.readyState === WebSocket.OPEN) {
              upstream.send(pending.shift()!);
            }
          });
          upstream.addEventListener('message', (ev) => {
            if (ws.readyState === 1) {
              ws.send(typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
            }
          });
          upstream.addEventListener('close', () => {
            try {
              ws.close(1011, 'Upstream daemon disconnected');
            } catch {}
          });
          upstream.addEventListener('error', () => {
            try {
              ws.close(1011, 'Upstream daemon error');
            } catch {}
          });
        } else if (localBridge) {
          const adapter = new BunBridgeSocket(ws);
          ws.data.adapter = adapter;
          localBridge.attach(adapter);
        }
      },
      message(ws, message) {
        if (ws.data.kind === 'terminal') {
          ws.data.adapter?.emitMessage(message);
          return;
        }
        if (ws.data.upstream) {
          const text =
            typeof message === 'string' ? message : new TextDecoder().decode(message);
          if (ws.data.upstream.readyState === WebSocket.OPEN) {
            ws.data.upstream.send(text);
          } else if (ws.data.upstream.readyState === WebSocket.CONNECTING) {
            ws.data.pendingUpstream?.push(text);
          }
          return;
        }
        ws.data.adapter?.emitMessage(message);
      },
      close(ws) {
        if (ws.data.kind === 'terminal') {
          ws.data.adapter?.emitClose();
          return;
        }
        if (ws.data.upstream) {
          try {
            ws.data.upstream.close();
          } catch {}
          ws.data.upstream = undefined;
          return;
        }
        ws.data.adapter?.emitClose();
      },
    },
  });

  serverRef = server;
  console.log(`[agy-web] listening on http://${host}:${server.port}`);
  console.log(
    `[agy-web] assets: ${useEmbeddedStatic ? `embedded (${EMBEDDED_ASSETS.size} files)` : staticDir}`,
  );
  if (daemonHttpUrl) {
    console.log(`[agy-web] daemon: ${daemonHttpUrl}`);
  } else {
    console.log(`[agy-web] embedded agent: ${agyBin} ${agyArgs.join(' ')} (cwd=${cwd})`);
  }
  if (requiredAuthToken) {
    console.log(`[agy-web] auth enabled — login URL: http://${host}:${server.port}/__login?t=${requiredAuthToken}`);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
