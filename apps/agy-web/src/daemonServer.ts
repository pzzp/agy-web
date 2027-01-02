import { homedir } from 'node:os';
import { PersistentAcpBridge } from '../../../packages/server/src/bridge.js';
import {
  dismissSessionSubagent,
  isSafeSessionId,
  isSafeSubagentId,
} from '../../../packages/server/src/sessionInspector.js';
import {
  appendAgyAppDataDirArg,
  DEFAULT_AGY_APP_DATA_DIR,
  ensureLoopbackNoProxyInProcess,
  getAgyAppDataDirName,
  getEffectiveProxySummary,
  isLoopbackHost,
  loadAgyWebConfig,
  resolveAgyBinary,
  validateAgyAppDataDirName,
  validateProxyUrl,
} from '../../../packages/server/src/agyWebConfig.js';
import { getBuildInfo } from '../../../packages/server/src/buildInfo.js';
import { isLoopbackDirect } from '../../../packages/server/src/routes/httpUtils.js';
import { BunBridgeSocket } from './bunSocket.js';

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  agyBin?: string;
  agyArgs?: string[];
  cwd?: string;
  proxy?: string;
  noProxy?: string;
  appDataDir?: string;
}

interface DaemonWsData {
  remote: string;
  adapter?: BunBridgeSocket;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

export async function runDaemonServer(opts: DaemonServerOptions = {}): Promise<void> {
  const cfg = await loadAgyWebConfig();
  const host =
    opts.host?.trim() ||
    process.env.AGY_WEB_DAEMON_HOST?.trim() ||
    process.env.ACP_AGENT_HOST?.trim() ||
    cfg.daemonHost ||
    '127.0.0.1';
  const port =
    opts.port ??
    (parseInt(process.env.AGY_WEB_DAEMON_PORT ?? process.env.ACP_AGENT_PORT ?? '', 10) ||
      cfg.daemonPort ||
      31006);
  let currentAgyBin = resolveAgyBinary(opts.agyBin ?? cfg.agyBin);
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

  if (!isLoopbackHost(host) && process.env.AGY_WEB_ALLOW_REMOTE_DAEMON !== '1') {
    throw new Error(
      `Refusing to bind unauthenticated agy-web-daemon to non-loopback host "${host}" (set AGY_WEB_ALLOW_REMOTE_DAEMON=1 to override)`,
    );
  }

  const proxyInfo = getEffectiveProxySummary(cfg, opts.proxy);
  let currentProxy = proxyInfo.effectiveProxy || undefined;
  let currentProxySource = proxyInfo.source;
  let currentNoProxy = opts.noProxy ?? proxyInfo.noProxy;
  ensureLoopbackNoProxyInProcess();

  const bridge = new PersistentAcpBridge({
    command: currentAgyBin,
    args: agyArgs,
    cwd,
    proxy: currentProxy,
    noProxy: currentNoProxy,
  });

  let shuttingDown = false;
  let serverRef: ReturnType<typeof Bun.serve<DaemonWsData>> | null = null;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[agy-web-daemon] shutting down...');
    bridge.shutdown();
    serverRef?.stop(true);
    process.exit(0);
  };

  const server = Bun.serve<DaemonWsData>({
    hostname: host,
    port,
    idleTimeout: 255,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const remote = srv.requestIP(req)?.address ?? '127.0.0.1';

      // Daemon is strictly internal (web server & CLI -> daemon), never browser-facing.
      // Rejecting any Origin or forwarded header prevents CSWSH and browser CSRF/RCE.
      if (
        req.headers.get('origin') ||
        req.headers.get('x-forwarded-for') ||
        req.headers.get('x-real-ip') ||
        req.headers.get('forwarded')
      ) {
        return jsonResponse({ error: 'Forbidden' }, 403);
      }
      if (isLoopbackHost(host)) {
        if (!isLoopbackDirect(req, remote)) {
          return jsonResponse({ error: 'Loopback only' }, 403);
        }
        const hostHeader = (req.headers.get('host') ?? '').trim().toLowerCase();
        if (hostHeader) {
          const hostname = hostHeader.startsWith('[')
            ? hostHeader.slice(1, hostHeader.indexOf(']'))
            : hostHeader.replace(/:\d+$/, '');
          if (!isLoopbackHost(hostname)) {
            return jsonResponse({ error: 'Forbidden host' }, 403);
          }
        }
      }

      if ((url.pathname === '/ws' || url.pathname === '/') && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        if (srv.upgrade(req, { data: { remote } })) return undefined;
        return jsonResponse({ error: 'WebSocket upgrade failed' }, 400);
      }

      if (url.pathname === '/healthz' && req.method === 'GET') {
        const build = getBuildInfo();
        const instanceId = process.env.AGY_WEB_INSTANCE_ID?.trim();
        return jsonResponse({
          ok: true,
          service: 'agy-web-daemon',
          version: build.version,
          commit: build.commit,
          buildDate: build.buildDate,
          compiled: build.compiled,
          platform: build.platform,
          ...(instanceId ? { instanceId } : {}),
          installed: bridge.isAgentInstalled(),
          agentPid: bridge.getAgentPid(),
          agentStartedAtMs: bridge.getAgentStartedAtMs(),
          agyBin: currentAgyBin,
          proxy: currentProxy ?? '',
          proxySource: currentProxySource,
          activePromptSessions: bridge.getActivePromptSessionIds(),
          pendingPermissionSessions: bridge.getPendingPermissionSessionIds(),
        });
      }

      if (url.pathname === '/internal/reload-agent' && req.method === 'POST') {
        const ct = (req.headers.get('content-type') ?? '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          return jsonResponse({ ok: false, error: 'Expected Content-Type: application/json' }, 415);
        }
        try {
          const body = (await req.json().catch(() => ({}))) as {
            proxy?: unknown;
            noProxy?: unknown;
          };
          const latestCfg = await loadAgyWebConfig();
          const latestProxy = getEffectiveProxySummary(latestCfg, opts.proxy);
          // Never allow arbitrary executable override via HTTP body; resolve only from CLI/config.
          const nextBin = resolveAgyBinary(opts.agyBin ?? latestCfg.agyBin);
          let nextProxy: string | undefined;
          let nextProxySource = latestProxy.source;
          if (opts.proxy?.trim()) {
            // CLI `--proxy` flag always takes precedence over HTTP body/config reloads.
            nextProxy = validateProxyUrl(opts.proxy);
            nextProxySource = 'cli';
          } else if (typeof body.proxy === 'string') {
            const raw = body.proxy.trim();
            nextProxy = raw ? validateProxyUrl(raw) : undefined;
            nextProxySource = raw ? latestProxy.source : 'none';
          } else {
            nextProxy = latestProxy.effectiveProxy || undefined;
          }
          const nextNoProxy =
            opts.noProxy ??
            (typeof body.noProxy === 'string' && body.noProxy.trim()
              ? body.noProxy.trim()
              : latestProxy.noProxy);
          currentAgyBin = nextBin;
          currentProxy = nextProxy;
          currentProxySource = nextProxySource;
          currentNoProxy = nextNoProxy;
          ensureLoopbackNoProxyInProcess();
          bridge.reloadAgent({
            command: currentAgyBin,
            proxy: currentProxy,
            noProxy: currentNoProxy,
          });
          return jsonResponse({
            ok: true,
            installed: bridge.isAgentInstalled(),
            agyBin: currentAgyBin,
            proxy: currentProxy ?? '',
          });
        } catch (err) {
          return jsonResponse(
            { ok: false, error: err instanceof Error ? err.message : 'Failed to reload agent' },
            400,
          );
        }
      }

      if (url.pathname === '/internal/shutdown' && req.method === 'POST') {
        setTimeout(shutdown, 30);
        return jsonResponse({ ok: true });
      }

      if (url.pathname === '/internal/active-sessions' && req.method === 'GET') {
        return jsonResponse({
          agentPid: bridge.getAgentPid(),
          agentStartedAtMs: bridge.getAgentStartedAtMs(),
          sessionIds: bridge.getActivePromptSessionIds(),
          pendingPermissionSessionIds: bridge.getPendingPermissionSessionIds(),
          touchedSessionIds: bridge.getTouchedSessionIds(),
          trackedTasks: bridge.getTrackedTasks(),
          dismissedSchedules: bridge.getDismissedSchedules(),
          dismissedSubagents: bridge.getDismissedSubagents(),
        });
      }

      if (url.pathname === '/internal/refresh-activity' && req.method === 'POST') {
        try {
          const body = (await req.json().catch(() => null)) as {
            sessionId?: unknown;
            taskId?: unknown;
          } | null;
          if (
            body &&
            typeof body.sessionId === 'string' &&
            body.sessionId.trim() &&
            typeof body.taskId === 'string' &&
            body.taskId.trim()
          ) {
            bridge.removeTrackedTask(body.sessionId.trim(), body.taskId.trim());
          }
        } catch {
          // Optional body
        }
        bridge.triggerActivityRefresh(true);
        return jsonResponse({ ok: true });
      }

      if (url.pathname === '/internal/dismiss-subagent' && req.method === 'POST') {
        try {
          const body = (await req.json()) as { sessionId?: unknown; subagentId?: unknown };
          const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          const subId = typeof body?.subagentId === 'string' ? body.subagentId.trim() : '';
          const res = await dismissSessionSubagent(sid, subId, bridge.getAgentPid());
          if (res.ok) {
            bridge.dismissSubagent(sid, subId);
          }
          bridge.triggerActivityRefresh(true);
          return jsonResponse(res, res.ok ? 200 : 400);
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid request body' }, 400);
        }
      }

      if (url.pathname === '/internal/dismiss-schedule' && req.method === 'POST') {
        try {
          const body = (await req.json()) as { sessionId?: unknown; taskId?: unknown };
          const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          const rawTaskId = typeof body?.taskId === 'string' ? body.taskId.trim() : '';
          const shortTaskId = rawTaskId.includes('/') ? rawTaskId.split('/').pop()! : rawTaskId;
          if (!sid || !shortTaskId || !isSafeSessionId(sid) || !isSafeSubagentId(shortTaskId)) {
            return jsonResponse({ ok: false, error: 'Invalid sessionId or taskId' }, 400);
          }
          bridge.dismissSchedule(sid, shortTaskId);
          bridge.triggerActivityRefresh(true);
          return jsonResponse({ ok: true });
        } catch {
          return jsonResponse({ ok: false, error: 'Invalid request body' }, 400);
        }
      }

      if (url.pathname === '/internal/session-cwds' && req.method === 'GET') {
        try {
          const cwds = await bridge.discoverSessionCwds();
          return jsonResponse({ cwds });
        } catch (err) {
          return jsonResponse(
            {
              error: err instanceof Error ? err.message : 'Failed to discover session workspaces',
            },
            500,
          );
        }
      }

      if (url.pathname === '/internal/sessions' && req.method === 'GET') {
        try {
          const sessions = await bridge.listSessions();
          return jsonResponse({ sessions });
        } catch (err) {
          return jsonResponse(
            {
              error: err instanceof Error ? err.message : 'Failed to list sessions',
            },
            500,
          );
        }
      }

      return jsonResponse({ error: 'Not found' }, 404);
    },
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
      backpressureLimit: 64 * 1024 * 1024,
      idleTimeout: 960,
      sendPings: true,
      open(ws) {
        const adapter = new BunBridgeSocket(ws);
        ws.data.adapter = adapter;
        console.log(`[agy-web-daemon] upstream client connected: ${ws.data.remote}`);
        bridge.attach(adapter);
      },
      message(ws, message) {
        ws.data.adapter?.emitMessage(message);
      },
      drain(ws) {
        ws.data.adapter?.emitDrain();
      },
      close(ws) {
        console.log(`[agy-web-daemon] upstream client disconnected: ${ws.data.remote}`);
        ws.data.adapter?.emitClose();
      },
    },
  });

  serverRef = server;
  console.log(`[agy-web-daemon] listening on http://${host}:${server.port}`);
  console.log(
    `[agy-web-daemon] agent: ${currentAgyBin} ${agyArgs.join(' ')} (cwd=${cwd}${currentProxy ? `, proxy=${currentProxy}` : ''}${bridge.isAgentInstalled() ? '' : ', not installed yet'})`,
  );

  // Warm up the persistent agy acp process in the background when installed
  if (bridge.isAgentInstalled()) {
    void bridge.discoverSessionCwds();
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
