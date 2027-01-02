import { handleAntigravityRoutes } from './antigravityRoutes.js';
import { handleBrowserBridgeRoutes } from './browserBridgeRoutes.js';
import { handleDispatcherRoutes } from './dispatcherRoutes.js';
import { handleFilesAndGitRoutes } from './filesAndGitRoutes.js';
import {
  HttpError,
  checkApiCsrf,
  errorRes,
  type ApiRouteContext,
  type RouteHandler,
} from './httpUtils.js';
import { handleSessionsRoutes } from './sessionsRoutes.js';
import { handleSharesRoutes } from './sharesRoutes.js';

export {
  ACTIVE_CONTENT_EXTS,
  COMPRESSIBLE_STATIC_EXTS,
  HttpError,
  MIME,
  MUTATING_METHODS,
  checkApiCsrf,
  createDaemonClient,
  createWorkspaceWatchPool,
  decodeRouteParam,
  errorRes,
  isAllowedOrigin,
  isLoopbackDirect,
  jsonRes,
  readJsonBody,
  readRawBody,
  serveNodeDiskFile,
  type ActiveSessionState,
  type ApiRouteContext,
  type DaemonClient,
  type DaemonClientOptions,
  type DaemonHealthSummary,
  type RouteHandler,
  type WorkspaceWatchPool,
} from './httpUtils.js';

const DOMAIN_HANDLERS: readonly RouteHandler[] = [
  handleAntigravityRoutes,
  handleBrowserBridgeRoutes,
  handleDispatcherRoutes,
  handleFilesAndGitRoutes,
  handleSessionsRoutes,
  handleSharesRoutes,
];

export function createApiHandler(
  ctx: ApiRouteContext,
): (req: Request, url: URL, remoteAddr: string) => Promise<Response | null> {
  return async (req: Request, url: URL, remoteAddr: string): Promise<Response | null> => {
    const csrfError = checkApiCsrf(req, url.pathname, ctx.extraAllowedOrigins);
    if (csrfError) return csrfError;

    try {
      for (const handler of DOMAIN_HANDLERS) {
        const response = await handler(req, url, remoteAddr, ctx);
        if (response) return response;
      }
      return null;
    } catch (err) {
      if (err instanceof HttpError) {
        return errorRes(err, err.message);
      }
      throw err;
    }
  };
}
