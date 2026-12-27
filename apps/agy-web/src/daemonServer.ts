import { homedir } from 'node:os';
import { PersistentAcpBridge } from '../../../examples/server/src/bridge.js';
import { dismissSessionSubagent } from '../../../examples/server/src/sessionInspector.js';
import {
  ensureLoopbackNoProxyInProcess,
  getEffectiveProxySummary,
  loadAgyWebConfig,
  resolveAgyBinary,
} from '../../../examples/server/src/agyWebConfig.js';
import { getBuildInfo } from '../../../examples/server/src/buildInfo.js';
import { BunBridgeSocket } from './bunSocket.js';

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  agyBin?: string;
  agyArgs?: string[];
  cwd?: string;
  proxy?: string;
  noProxy?: string;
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
  let currentProxy = proxyInfo.effectiveProxy || undefined;
  let currentNoProxy = opts.noProxy ?? proxyInfo.noProxy;
  ensureLoopbackNoProxyInProcess(currentNoProxy);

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

      if ((url.pathname === '/ws' || url.pathname === '/') && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const remote = srv.requestIP(req)?.address ?? '127.0.0.1';
        if (srv.upgrade(req, { data: { remote } })) return undefined;
        return jsonResponse({ error: 'WebSocket upgrade failed' }, 400);
      }

      if (url.pathname === '/healthz' && req.method === 'GET') {
        const build = getBuildInfo();
        return jsonResponse({
          ok: true,
          service: 'agy-web-daemon',
          version: build.version,
          commit: build.commit,
          buildDate: build.buildDate,
          compiled: build.compiled,
          installed: bridge.isAgentInstalled(),
          agentPid: bridge.getAgentPid(),
          agentStartedAtMs: bridge.getAgentStartedAtMs(),
          agyBin: currentAgyBin,
          proxy: currentProxy ?? '',
          proxySource: proxyInfo.source,
          activePromptSessions: bridge.getActivePromptSessionIds(),
          pendingPermissionSessions: bridge.getPendingPermissionSessionIds(),
        });
      }

      if (url.pathname === '/internal/reload-agent' && req.method === 'POST') {
        try {
          const body = (await req.json().catch(() => ({}))) as {
            agyBin?: unknown;
            proxy?: unknown;
            noProxy?: unknown;
          };
          const latestCfg = await loadAgyWebConfig();
          const latestProxy = getEffectiveProxySummary(latestCfg, opts.proxy);
          const nextBin =
            typeof body.agyBin === 'string' && body.agyBin.trim()
              ? body.agyBin.trim()
              : resolveAgyBinary(opts.agyBin ?? latestCfg.agyBin);
          const nextProxy =
            typeof body.proxy === 'string'
              ? body.proxy.trim() || undefined
              : latestProxy.effectiveProxy || undefined;
          const nextNoProxy =
            typeof body.noProxy === 'string' && body.noProxy.trim()
              ? body.noProxy.trim()
              : opts.noProxy ?? latestProxy.noProxy;
          currentAgyBin = nextBin;
          currentProxy = nextProxy;
          currentNoProxy = nextNoProxy;
          ensureLoopbackNoProxyInProcess(currentNoProxy);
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
            500,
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
          bridge.triggerActivityRefresh(true);
          return jsonResponse(res, res.ok ? 200 : 400);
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

      return jsonResponse({ error: 'Not found' }, 404);
    },
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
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
