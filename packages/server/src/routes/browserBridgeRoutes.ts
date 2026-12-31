import {
  BrowserBridgeError,
  type BrowserBridgePollBody,
  type BrowserBridgeReplyBody,
} from '../browserBridge.js';
import {
  errorRes,
  isLoopbackDirect,
  jsonRes,
  readJsonBody,
  type ApiRouteContext,
} from './httpUtils.js';

export async function handleBrowserBridgeRoutes(
  req: Request,
  url: URL,
  remoteAddr: string,
  ctx: ApiRouteContext,
): Promise<Response | null> {
  if (!url.pathname.startsWith('/api/browser-bridge/')) {
    return null;
  }

  if (url.pathname === '/api/browser-bridge/status' && req.method === 'GET') {
    return jsonRes(ctx.browserBridge.getStatus(), 200, true);
  }

  if (
    url.pathname === '/api/browser-bridge/extension.zip' &&
    (req.method === 'GET' || req.method === 'HEAD')
  ) {
    if (!ctx.extensionZipPath) {
      return jsonRes({ error: 'Browser bridge extension package not built' }, 404);
    }
    const res = await ctx.serveFile(
      ctx.extensionZipPath,
      {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="agy-web-browser-bridge-extension.zip"',
        'Cache-Control': 'no-cache',
      },
      req.method === 'HEAD',
    );
    if (!res) {
      return jsonRes({ error: 'Browser bridge extension package not built' }, 404);
    }
    return res;
  }

  if (url.pathname === '/api/browser-bridge/poll' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req)) ?? {}) as BrowserBridgePollBody;
      const payload = await ctx.browserBridge.pollAsync(body, req.signal);
      return jsonRes(payload, 200, true);
    } catch (err) {
      return errorRes(err, 'Invalid poll body');
    }
  }

  if (url.pathname === '/api/browser-bridge/reply' && req.method === 'POST') {
    try {
      const body = ((await readJsonBody(req, 8 * 1024 * 1024)) ?? {}) as BrowserBridgeReplyBody;
      const result = ctx.browserBridge.handleReply(body);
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
      const result = await ctx.browserBridge.request(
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

  return null;
}
