import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { cancelAgyOAuthLogin } from './agyBootstrap.js';
import { getEffectiveProxySummary, loadAgyWebConfig } from './agyWebConfig.js';
import { PersistentAcpBridge } from './bridge.js';
import { BrowserBridge } from './browserBridge.js';
import { getBuildInfo } from './buildInfo.js';
import { getPublicSessionShare, renderShareShellHtml } from './sessionShares.js';
import {
  COMPRESSIBLE_STATIC_EXTS,
  createApiHandler,
  createDaemonClient,
  createWorkspaceWatchPool,
  isAllowedOrigin,
  MIME,
  nodeReqToWebRequest,
  sendWebResponseToNode,
  serveNodeDiskFile,
} from './routes/index.js';
import { attachTerminalWebSocket, shutdownAllTerminals } from './terminalBridge.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PORT = parseInt(process.env.ACP_PORT ?? '31004', 10);
const HOST = process.env.ACP_HOST ?? '127.0.0.1';
let agentCommand = process.env.ACP_AGENT ?? join(homedir(), '.local', 'bin', 'agy');
const AGENT_ARGS = (process.env.ACP_AGENT_ARGS ?? 'acp').split(' ').filter(Boolean);
const AGENT_CWD = process.env.ACP_CWD ?? homedir();
const ACP_AGENT_WS_URL = process.env.ACP_AGENT_WS_URL?.trim() || '';
const ACP_AGENT_HTTP_URL = process.env.ACP_AGENT_HTTP_URL?.trim().replace(/\/+$/, '') || '';
const STATIC_DIR = resolve(process.env.ACP_STATIC_DIR ?? join(__dirname, '../../demo/dist'));
const BROWSER_BRIDGE_ZIP = resolve(
  process.env.ACP_BROWSER_BRIDGE_ZIP ?? join(__dirname, '../../browser-bridge-extension.zip'),
);
const ALLOWED_ORIGINS = new Set(
  (process.env.ACP_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

const buildInfo = getBuildInfo();
const proxySummary = getEffectiveProxySummary(await loadAgyWebConfig());
const browserBridge = new BrowserBridge();
const watchPool = createWorkspaceWatchPool();

const localBridge = ACP_AGENT_WS_URL
  ? null
  : new PersistentAcpBridge({
      command: agentCommand,
      args: AGENT_ARGS,
      cwd: AGENT_CWD,
    });

const daemon = createDaemonClient({
  daemonHttpUrl: ACP_AGENT_HTTP_URL,
  localBridge,
  buildInfo,
  getAgyBin: () => agentCommand,
  setAgyBin: (next) => {
    agentCommand = next;
  },
  effectiveProxy: proxySummary.effectiveProxy,
  proxySource: proxySummary.source,
});

const handleApi = createApiHandler({
  serviceName: 'agy-web',
  mode: ACP_AGENT_WS_URL ? 'proxy' : 'embedded',
  buildInfo,
  defaultCwd: AGENT_CWD,
  getAgyBin: () => agentCommand,
  setAgyBin: (next) => {
    agentCommand = next;
  },
  extraAllowedOrigins: ALLOWED_ORIGINS,
  daemon,
  browserBridge,
  watchPool,
  extensionZipPath: BROWSER_BRIDGE_ZIP,
  serveFile: serveNodeDiskFile,
});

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
        body = gzipSync(await readFile(target), { level: 6 });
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

  upstream.on('close', (code, reason) => closeSafe(clientWs, code, reason));
  upstream.on('error', (err) => {
    console.warn(`[acp-server] upstream ws error (${remote}): ${err.message}`);
    closeSafe(clientWs, 1011, 'Upstream ACP agent unavailable');
  });
  clientWs.on('close', (code, reason) => closeSafe(upstream, code, reason));
  clientWs.on('error', () => upstream.terminate());
}

const httpServer = createServer(async (req, res) => {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Malformed request URL' }));
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (url.pathname.startsWith('/api/') || /^\/share\/[^/]+\/snapshot\.json$/.test(url.pathname)) {
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.once('close', onClose);
    try {
      const webReq = nodeReqToWebRequest(req, url, ac.signal);
      const remoteAddr = req.socket?.remoteAddress ?? '127.0.0.1';
      const webRes = await handleApi(webReq, url, remoteAddr);
      if (webRes) {
        await sendWebResponseToNode(webRes, res, req.method === 'HEAD');
        return;
      }
    } finally {
      res.off('close', onClose);
    }
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (url.pathname.startsWith('/share/assets/')) {
      if (await serveStatic(req, url.pathname.slice('/share'.length), res)) return;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    const shareTrailingMatch = url.pathname.match(/^\/share\/([^/]+)\/$/);
    if (shareTrailingMatch) {
      res.writeHead(301, { Location: `../${shareTrailingMatch[1]}` });
      res.end();
      return;
    }
    const sharePageMatch = url.pathname.match(/^\/share\/([^/]+)$/);
    if (sharePageMatch) {
      const share = await getPublicSessionShare(sharePageMatch[1]);
      if (!share) {
        res.writeHead(404, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(
          '<!doctype html><meta charset="utf-8"><title>Page Not Found</title><body style="font-family:system-ui,sans-serif;max-width:460px;margin:96px auto;padding:0 20px;color:#888"><h2>Page not found</h2><p>This shared link does not exist or is no longer available.</p></body>',
        );
        return;
      }
      const rawHtml = await readFile(join(STATIC_DIR, 'index.html'), 'utf-8').catch(() => null);
      if (rawHtml !== null) {
        const html = renderShareShellHtml(rawHtml, share.title);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }
    }

    if (await serveStatic(req, url.pathname, res)) return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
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
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  } catch {
    socket.destroy();
    return;
  }
  const webReq = nodeReqToWebRequest(req, url, new AbortController().signal);
  if (!isAllowedOrigin(webReq, ALLOWED_ORIGINS)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (url.pathname === '/ws' || url.pathname === '/') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  } else if (url.pathname === '/ws/terminal') {
    terminalWss.handleUpgrade(req, socket, head, (ws) => terminalWss.emit('connection', ws, req));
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
    console.log(
      `[acp-server] upstream agent: ws=${ACP_AGENT_WS_URL} http=${ACP_AGENT_HTTP_URL || '(disabled)'}`,
    );
  } else {
    console.log(
      `[acp-server] embedded agent: ${agentCommand} ${AGENT_ARGS.join(' ')} (cwd=${AGENT_CWD})`,
    );
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[acp-server] shutting down...');
  cancelAgyOAuthLogin();
  for (const client of wss.clients) {
    closeSafe(client, 1012, 'Server restarting');
  }
  for (const client of terminalWss.clients) {
    closeSafe(client, 1012, 'Server restarting');
  }
  watchPool.shutdown();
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
