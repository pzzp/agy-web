import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { cancelAgyOAuthLogin } from '../../../packages/server/src/agyBootstrap.js';
import {
  appendAgyAppDataDirArg,
  DEFAULT_AGY_APP_DATA_DIR,
  ensureLoopbackNoProxyInProcess,
  formatHttpUrl,
  getAgyAppDataDirName,
  getEffectiveProxySummary,
  isLoopbackHost,
  isWildcardHost,
  loadAgyWebConfig,
  resolveAccessibleUrls,
  resolveAgyBinary,
  validateAgyAppDataDirName,
} from '../../../packages/server/src/agyWebConfig.js';
import { PersistentAcpBridge } from '../../../packages/server/src/bridge.js';
import { BrowserBridge } from '../../../packages/server/src/browserBridge.js';
import { getBuildInfo } from '../../../packages/server/src/buildInfo.js';
import {
  getPublicSessionShare,
  prefersShareMarkdown,
  renderShareMarkdown,
  renderShareShellHtml,
} from '../../../packages/server/src/sessionShares.js';
import {
  COMPRESSIBLE_STATIC_EXTS,
  createApiHandler,
  createDaemonClient,
  createWorkspaceWatchPool,
  isAllowedOrigin,
  isLoopbackDirect,
  jsonRes,
  MIME,
} from '../../../packages/server/src/routes/index.js';
import {
  attachTerminalWebSocket,
  shutdownAllTerminals,
} from '../../../packages/server/src/terminalBridge.js';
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
  appDataDir?: string;
}

const AUTH_COOKIE_NAME = 'agy_web_token';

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
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function relativeToAppRoot(pathname: string, target: string): string {
  const depth = (pathname.replace(/^\/+/, '').match(/\//g) ?? []).length;
  const prefix = depth === 0 ? './' : '../'.repeat(depth);
  return `${prefix}${target}`;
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
  <form class="card" method="post" action="./__login">
    <h1>AGY Web</h1>
    <p>Unofficial Web UI for Google Antigravity</p>
    ${errorMsg ? `<div class="err">${errorMsg}</div>` : ''}
    <input name="t" type="password" placeholder="Access token" autofocus autocomplete="current-password" />
    <button type="submit">Continue</button>
  </form>
</body>
</html>`;
}

async function serveBunFile(
  filePath: string,
  headers: Record<string, string>,
  headOnly = false,
): Promise<Response | null> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) return null;
  return new Response(headOnly ? null : file, {
    status: 200,
    headers: {
      'Content-Length': String(file.size),
      ...headers,
    },
  });
}

export async function runWebServer(opts: WebServerOptions = {}): Promise<void> {
  const __dirname = fileURLToPath(new URL('.', import.meta.url));
  const cfg = await loadAgyWebConfig();
  const buildInfo = getBuildInfo();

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
  const appDataDir = getAgyAppDataDirName(
    opts.appDataDir ? validateAgyAppDataDirName(opts.appDataDir) : cfg.appDataDir,
  );
  if (appDataDir !== DEFAULT_AGY_APP_DATA_DIR) {
    process.env.AGY_APP_DATA_DIR = appDataDir;
  }
  const rawAgyArgs =
    opts.agyArgs ??
    (process.env.AGY_WEB_AGY_ARGS ?? process.env.ACP_AGENT_ARGS ?? 'acp')
      .split(' ')
      .filter(Boolean);
  const agyArgs = appendAgyAppDataDirArg(rawAgyArgs, appDataDir);
  const cwd =
    opts.cwd?.trim() ||
    process.env.AGY_WEB_CWD?.trim() ||
    process.env.ACP_CWD?.trim() ||
    cfg.cwd ||
    homedir();

  const proxyInfo = getEffectiveProxySummary(cfg, opts.proxy);
  const effectiveNoProxy = opts.noProxy ?? proxyInfo.noProxy;
  ensureLoopbackNoProxyInProcess();

  const explicitStaticDir =
    opts.staticDir?.trim() ||
    process.env.AGY_WEB_STATIC_DIR?.trim() ||
    process.env.ACP_STATIC_DIR?.trim() ||
    '';
  const staticDir = resolve(explicitStaticDir || join(__dirname, '../../web/dist'));
  const useEmbeddedStatic = !explicitStaticDir && EMBEDDED_ASSETS.size > 0;

  const explicitExtZip =
    opts.extensionZipPath?.trim() ||
    process.env.AGY_WEB_EXTENSION_ZIP?.trim() ||
    process.env.ACP_BROWSER_BRIDGE_ZIP?.trim() ||
    '';
  const diskExtZip = resolve(
    explicitExtZip || join(__dirname, '../../../dist/browser-bridge-extension.zip'),
  );
  const extensionZipPath =
    !explicitExtZip && EMBEDDED_EXTENSION_ZIP ? EMBEDDED_EXTENSION_ZIP : diskExtZip;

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
    } else if (!isLoopbackHost(host)) {
      // Keep auto-generated non-loopback tokens ephemeral in memory so future
      // loopback restarts are not permanently locked into auth mode.
      requiredAuthToken = randomBytes(24).toString('hex');
    }
  }

  const browserBridge = new BrowserBridge();
  const watchPool = createWorkspaceWatchPool();
  const localBridge = daemonWsUrl
    ? null
    : new PersistentAcpBridge({
        command: agyBin,
        args: agyArgs,
        cwd,
        proxy: proxyInfo.effectiveProxy || undefined,
        noProxy: effectiveNoProxy,
      });

  const daemon = createDaemonClient({
    daemonHttpUrl,
    localBridge,
    buildInfo,
    getAgyBin: () => agyBin,
    setAgyBin: (next) => {
      agyBin = next;
    },
    agyBinOption: opts.agyBin,
    proxyOption: opts.proxy,
    noProxyOption: opts.noProxy,
    effectiveProxy: proxyInfo.effectiveProxy,
    proxySource: proxyInfo.source,
  });
  daemon.triggerBackgroundCwdsRefresh();

  let shuttingDown = false;
  let serverRef: ReturnType<typeof Bun.serve<WebWsData>> | null = null;

  const handleApi = createApiHandler({
    serviceName: 'agy-web',
    mode: daemonWsUrl ? 'proxy' : 'embedded',
    buildInfo,
    defaultCwd: cwd,
    getApiBaseUrl: () =>
      formatHttpUrl(isWildcardHost(host) ? '127.0.0.1' : host, serverRef?.port ?? port),
    getAgyBin: () => agyBin,
    setAgyBin: (next) => {
      agyBin = next;
    },
    agyBinOption: opts.agyBin,
    proxyOption: opts.proxy,
    noProxyOption: opts.noProxy,
    daemon,
    browserBridge,
    watchPool,
    extensionZipPath,
    serveFile: serveBunFile,
  });

  // Gzip static asset cache
  const gzipCache = new Map<string, Uint8Array<ArrayBuffer>>();
  const MAX_GZIP_CACHE = 64;

  function cacheGzip(key: string, raw: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
    const cached = gzipCache.get(key);
    if (cached) return cached;
    const compressed = new Uint8Array(gzipSync(raw, { level: 6 }));
    if (gzipCache.size >= MAX_GZIP_CACHE) {
      const oldest = gzipCache.keys().next().value;
      if (oldest !== undefined) gzipCache.delete(oldest);
    }
    gzipCache.set(key, compressed);
    return compressed;
  }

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
      const body = useGzip
        ? cacheGzip(key, new Uint8Array(await file.arrayBuffer()))
        : new Uint8Array(await file.arrayBuffer());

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
    const raw = new Uint8Array(await readFile(target));
    const body = useGzip ? cacheGzip(`${target}:${fileStat.mtimeMs}:${fileStat.size}`, raw) : raw;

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

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[agy-web] shutting down...');
    cancelAgyOAuthLogin();
    watchPool.shutdown();
    browserBridge.shutdown();
    shutdownAllTerminals();
    localBridge?.shutdown();
    serverRef?.stop(true);
    process.exit(0);
  };

  function isLoopbackCliOnlyRoute(req: Request, pathname: string): boolean {
    if (req.method === 'GET' && pathname === '/api/health') return true;
    if (req.method === 'POST' && pathname === '/internal/shutdown') return true;
    if (
      req.method === 'POST' &&
      (pathname === '/api/browser-bridge/read-page' ||
        pathname === '/api/browser-bridge/fetch' ||
        pathname === '/api/browser-bridge/page-actions')
    ) {
      return true;
    }
    // Narrow allowlist for Dispatcher Agent CLI calls on direct loopback only.
    // Browser-only routes (/state, /events, /segments, /clear) and destructive
    // DELETE /api/dispatcher/tasks/:id always require normal authentication.
    if (
      (req.method === 'GET' &&
        (pathname === '/api/dispatcher/projects' || pathname === '/api/dispatcher/sessions')) ||
      (req.method === 'POST' &&
        (pathname === '/api/dispatcher/projects/prepare' ||
          pathname === '/api/dispatcher/tasks' ||
          pathname === '/api/dispatcher/sessions/rename' ||
          pathname === '/api/dispatcher/ui/focus')) ||
      (req.method === 'PATCH' && /^\/api\/dispatcher\/tasks\/[^/]+$/.test(pathname))
    ) {
      return true;
    }
    return false;
  }

  const PUBLIC_SHARE_PAGE_RE = /^\/share\/[A-Za-z0-9_-]{8,64}\/?$/;
  const PUBLIC_SHARE_MARKDOWN_RE = /^\/share\/[A-Za-z0-9_-]{8,64}\.md$/;
  const PUBLIC_SHARE_SNAPSHOT_RE = /^\/share\/[A-Za-z0-9_-]{8,64}\/snapshot\.json$/;
  const PUBLIC_SHARE_IMAGE_RE = /^\/share\/[A-Za-z0-9_-]{8,64}\/images\/\d+\.[A-Za-z0-9]{1,8}$/;
  const PUBLIC_SHARE_ASSET_RE = /^\/share\/assets\/[^/]+\.[A-Za-z0-9]{1,12}$/;

  function isPublicSharePath(pathname: string): boolean {
    return (
      PUBLIC_SHARE_PAGE_RE.test(pathname) ||
      PUBLIC_SHARE_MARKDOWN_RE.test(pathname) ||
      PUBLIC_SHARE_SNAPSHOT_RE.test(pathname) ||
      PUBLIC_SHARE_IMAGE_RE.test(pathname) ||
      PUBLIC_SHARE_ASSET_RE.test(pathname)
    );
  }

  function isRequestAuthenticated(req: Request, remoteAddr: string, pathname: string): boolean {
    if (!requiredAuthToken) return true;
    // Public read-only share routes (/share/<id>, /share/<id>/snapshot.json, /share/assets/<file.ext>)
    if ((req.method === 'GET' || req.method === 'HEAD') && isPublicSharePath(pathname)) {
      return true;
    }
    // Non-browser local CLI health/shutdown/bridge RPC calls on loopback
    if (isLoopbackCliOnlyRoute(req, pathname) && isLoopbackDirect(req, remoteAddr)) {
      return true;
    }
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

      if (requiredAuthToken && url.pathname === '/__login') {
        if (req.method === 'POST') {
          let supplied = '';
          const ct = (req.headers.get('content-type') ?? '').toLowerCase();
          if (ct.startsWith('application/x-www-form-urlencoded')) {
            const params = new URLSearchParams(await req.text());
            supplied = params.get('t')?.trim() ?? '';
          } else if (ct.startsWith('application/json')) {
            const parsed = (await req.json().catch(() => null)) as { t?: unknown } | null;
            supplied = typeof parsed?.t === 'string' ? parsed.t.trim() : '';
          }
          if (supplied && tokensEqual(supplied, requiredAuthToken)) {
            const isHttps =
              url.protocol === 'https:' ||
              req.headers.get('x-forwarded-proto') === 'https';
            return new Response(null, {
              status: 302,
              headers: {
                Location: './',
                'Cache-Control': 'no-store',
                'Set-Cookie': `${AUTH_COOKIE_NAME}=${encodeURIComponent(requiredAuthToken)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`,
              },
            });
          }
          return new Response(renderLoginHtml('Invalid access token'), {
            status: 401,
            headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
          });
        }
        return new Response(renderLoginHtml(), {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }

      if (!isRequestAuthenticated(req, remoteAddr, url.pathname)) {
        if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) {
          return jsonRes({ error: 'Authentication required' }, 401, true);
        }
        return new Response(null, {
          status: 302,
          headers: { Location: relativeToAppRoot(url.pathname, '__login') },
        });
      }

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

      if (url.pathname === '/internal/shutdown' && req.method === 'POST') {
        const authHeader = req.headers.get('authorization') ?? '';
        const hasValidCliBearer =
          Boolean(requiredAuthToken) &&
          !req.headers.get('origin') &&
          !req.headers.get('x-forwarded-for') &&
          !req.headers.get('x-real-ip') &&
          !req.headers.get('forwarded') &&
          authHeader.startsWith('Bearer ') &&
          tokensEqual(authHeader.slice(7).trim(), requiredAuthToken!);
        if (!isLoopbackDirect(req, remoteAddr) && !hasValidCliBearer) {
          return jsonRes({ error: 'Loopback only' }, 403);
        }
        setTimeout(shutdown, 30);
        return jsonRes({ ok: true });
      }

      const apiResponse = await handleApi(req, url, remoteAddr);
      if (apiResponse) return apiResponse;

      if (req.method === 'GET' || req.method === 'HEAD') {
        // Public share routes: canonicalize trailing slash, serve shared assets under /share/assets/*,
        // and serve the SPA shell for existing /share/<shareId> links. Never let unknown /share/* paths
        // fall through to the authenticated workbench SPA index.html.
        if (url.pathname === '/share' || url.pathname.startsWith('/share/')) {
          if (url.pathname.startsWith('/share/assets/')) {
            const relAsset = url.pathname.slice('/share'.length);
            if (!extname(relAsset)) {
              return jsonRes({ error: 'Not found' }, 404);
            }
            const assetResp = await serveStatic(req, relAsset);
            if (assetResp) return assetResp;
            return jsonRes({ error: 'Not found' }, 404);
          }
          const shareTrailingMatch = url.pathname.match(/^\/share\/([^/]+)\/$/);
          if (shareTrailingMatch) {
            return new Response(null, {
              status: 301,
              headers: { Location: `../${shareTrailingMatch[1]}` },
            });
          }
          const sharePageMatch = url.pathname.match(/^\/share\/([^/]+)$/);
          if (sharePageMatch) {
            const share = await getPublicSessionShare(sharePageMatch[1]);
            if (!share) {
              return new Response(
                '<!doctype html><meta charset="utf-8"><title>Page Not Found</title><body style="font-family:system-ui,sans-serif;max-width:460px;margin:96px auto;padding:0 20px;color:#888"><h2>Page not found</h2><p>This shared link does not exist or is no longer available.</p></body>',
                { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' } },
              );
            }
            if (prefersShareMarkdown(req.headers.get('accept'))) {
              const markdown = renderShareMarkdown(share);
              return new Response(req.method === 'HEAD' ? null : markdown, {
                status: 200,
                headers: {
                  'Content-Type': 'text/markdown; charset=utf-8',
                  'Cache-Control': 'no-cache',
                  Vary: 'Accept',
                  'X-Content-Type-Options': 'nosniff',
                },
              });
            }
            const embeddedIndex = useEmbeddedStatic ? EMBEDDED_ASSETS.get('/index.html') : undefined;
            const rawHtml = embeddedIndex
              ? await Bun.file(embeddedIndex).text()
              : await readFile(join(staticDir, 'index.html'), 'utf-8').catch(() => null);
            if (rawHtml !== null) {
              const html = renderShareShellHtml(rawHtml, share.title, share.shareId, {
                showTitle: share.showTitle,
              });
              return new Response(req.method === 'HEAD' ? null : html, {
                status: 200,
                headers: {
                  'Content-Type': 'text/html; charset=utf-8',
                  'Cache-Control': 'no-cache',
                  Vary: 'Accept',
                  Link: `<./${encodeURIComponent(share.shareId)}.md>; rel="alternate"; type="text/markdown"`,
                },
              });
            }
          }
          return jsonRes({ error: 'Not found' }, 404);
        }

        const staticResp = await serveStatic(req, url.pathname);
        if (staticResp) return staticResp;
      }

      return jsonRes({ error: 'Not found' }, 404);
    },
    websocket: {
      perMessageDeflate: true,
      maxPayloadLength: 64 * 1024 * 1024,
      backpressureLimit: 64 * 1024 * 1024,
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
          const acpData = ws.data;
          const adapter = new BunBridgeSocket(ws);
          acpData.adapter = adapter;
          const pending: string[] = [];
          acpData.pendingUpstream = pending;
          const upstream = new WebSocket(daemonWsUrl);
          acpData.upstream = upstream;
          adapter.on('close', () => {
            const up = acpData.upstream;
            acpData.upstream = undefined;
            acpData.pendingUpstream = undefined;
            if (up) {
              try {
                up.close();
              } catch {}
            }
          });
          upstream.addEventListener('open', () => {
            while (pending.length > 0 && upstream.readyState === WebSocket.OPEN) {
              upstream.send(pending.shift()!);
            }
          });
          upstream.addEventListener('message', (ev) => {
            adapter.send(
              typeof ev.data === 'string'
                ? ev.data
                : ev.data instanceof Uint8Array
                  ? ev.data
                  : new Uint8Array(ev.data as ArrayBuffer),
            );
          });
          upstream.addEventListener('close', () => {
            adapter.close(1011, 'Upstream daemon disconnected');
          });
          upstream.addEventListener('error', () => {
            adapter.close(1011, 'Upstream daemon error');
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
          const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
          if (ws.data.upstream.readyState === WebSocket.OPEN) {
            ws.data.upstream.send(text);
          } else if (ws.data.upstream.readyState === WebSocket.CONNECTING) {
            ws.data.pendingUpstream?.push(text);
          }
          return;
        }
        ws.data.adapter?.emitMessage(message);
      },
      drain(ws) {
        ws.data.adapter?.emitDrain();
      },
      close(ws) {
        ws.data.adapter?.emitClose();
      },
    },
  });

  serverRef = server;
  const bindUrl = formatHttpUrl(host, server.port);
  const { localUrl, networkUrls } = resolveAccessibleUrls(host, server.port);
  console.log(`[agy-web] listening on ${bindUrl}`);
  if (isWildcardHost(host)) {
    if (localUrl) console.log(`[agy-web] local:   ${localUrl}`);
    for (const url of networkUrls) {
      console.log(`[agy-web] network: ${url}`);
    }
  }
  console.log(
    `[agy-web] assets: ${useEmbeddedStatic ? `embedded (${EMBEDDED_ASSETS.size} files)` : staticDir}`,
  );
  if (daemonHttpUrl) {
    console.log(`[agy-web] daemon: ${daemonHttpUrl}`);
  } else {
    console.log(`[agy-web] embedded agent: ${agyBin} ${agyArgs.join(' ')} (cwd=${cwd})`);
  }
  if (requiredAuthToken) {
    const loginUrl = networkUrls.length === 1 ? networkUrls[0] : (localUrl ?? bindUrl);
    console.log(
      networkUrls.length > 1
        ? '[agy-web] auth enabled — open any URL above and sign in with token:'
        : `[agy-web] auth enabled — open ${loginUrl}/ and sign in with token:`,
    );
    console.log(`[agy-web] token: ${requiredAuthToken}`);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
