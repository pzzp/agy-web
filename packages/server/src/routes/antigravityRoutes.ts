import {
  cancelAgyOAuthLogin,
  getAgyBootstrapStatus,
  getAgyInstallProgress,
  installAgyBinary,
  logoutAgy,
  startAgyOAuthLogin,
  submitAgyOAuthCode,
  subscribeAgyInstallProgress,
} from '../agyBootstrap.js';
import {
  readAgyQuota,
  readAgySettings,
  readAgyStatus,
  SettingsConflictError,
  writeAgySettings,
} from '../agySettings.js';
import {
  findInstalledAgyBinary,
  getAgyWebConfigPath,
  getEffectiveProxySummary,
  loadAgyWebConfig,
  resolveAgyBinary,
  updateAgyWebConfig,
  validateProxyUrl,
} from '../agyWebConfig.js';
import {
  errorRes,
  HttpError,
  jsonRes,
  readJsonBody,
  type ApiRouteContext,
} from './httpUtils.js';

export async function handleAntigravityRoutes(
  req: Request,
  url: URL,
  _remoteAddr: string,
  ctx: ApiRouteContext,
): Promise<Response | null> {
  // ── Health ────────────────────────────────────────────────────────────────
  if (url.pathname === '/api/health' && req.method === 'GET') {
    const daemon = await ctx.daemon.queryHealth();
    const instanceId = process.env.AGY_WEB_INSTANCE_ID?.trim();
    return jsonRes(
      {
        ok: true,
        service: ctx.serviceName,
        mode: ctx.mode,
        version: ctx.buildInfo.version,
        commit: ctx.buildInfo.commit,
        buildDate: ctx.buildInfo.buildDate,
        runtime: ctx.buildInfo.runtime,
        platform: ctx.buildInfo.platform,
        ...(instanceId ? { instanceId } : {}),
        agentReachable: daemon.reachable,
        agentPid: daemon.agentPid,
      },
      200,
      true,
    );
  }

  // ── AGY Bootstrap (zero-CLI binary install) & Pure-Web OAuth Auth ─────────
  if (url.pathname === '/api/agy/bootstrap/status' && req.method === 'GET') {
    try {
      const latest = await loadAgyWebConfig();
      const currentBin = resolveAgyBinary(ctx.agyBinOption ?? latest.agyBin);
      if (findInstalledAgyBinary(currentBin)) {
        ctx.setAgyBin(currentBin);
      }
      const status = await getAgyBootstrapStatus({
        agyBin: ctx.agyBinOption ?? latest.agyBin,
        proxy: ctx.proxyOption,
        noProxy: ctx.noProxyOption,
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
        proxy: ctx.proxyOption,
        noProxy: ctx.noProxyOption,
      }).then(async (done) => {
        if (done.installedPath) {
          ctx.setAgyBin(done.installedPath);
          if (targetPath) {
            await updateAgyWebConfig({ agyBin: done.installedPath });
          }
          await ctx.daemon.reloadAgent({ agyBin: done.installedPath });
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
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (unsub) {
        unsub();
        unsub = null;
      }
      if (hb) {
        clearInterval(hb);
        hb = null;
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        req.signal.addEventListener('abort', cleanup, { once: true });
        const send = (payload: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            cleanup();
          }
        };
        send(getAgyInstallProgress());
        unsub = subscribeAgyInstallProgress((p) => send(p));
        hb = setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            cleanup();
          }
        }, 15_000);
      },
      cancel: cleanup,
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
        agyBin: ctx.agyBinOption ?? latest.agyBin,
        proxy: ctx.proxyOption,
        noProxy: ctx.noProxyOption,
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
        proxy: ctx.proxyOption,
        noProxy: ctx.noProxyOption,
      });
      if (res.ok) {
        await ctx.daemon.reloadAgent();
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
        agyBin: ctx.agyBinOption ?? latest.agyBin,
        proxy: ctx.proxyOption,
        noProxy: ctx.noProxyOption,
      });
      await ctx.daemon.reloadAgent();
      return jsonRes(res, 200, true);
    } catch (err) {
      return errorRes(err, 'Failed to sign out');
    }
  }

  // ── AGY Web Config (proxy & web-only settings, separate from agy settings.json) ──
  if (url.pathname === '/api/agy-web/config' && req.method === 'GET') {
    const latest = await loadAgyWebConfig();
    const summary = getEffectiveProxySummary(latest, ctx.proxyOption);
    const daemon = await ctx.daemon.queryHealth();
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
        daemonMode: ctx.mode,
        agyBin: ctx.getAgyBin(),
        build: ctx.buildInfo,
        ...(daemon.version || daemon.commit
          ? {
              daemonBuild: {
                version: daemon.version,
                commit: daemon.commit,
                buildDate: daemon.buildDate,
              },
            }
          : {}),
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
      const summary = getEffectiveProxySummary(saved, ctx.proxyOption);
      const daemonConfigChanged = 'proxy' in patch || 'noProxy' in patch || 'agyBin' in patch;
      let appliedLive = false;
      if (body.reloadDaemon === true && daemonConfigChanged) {
        appliedLive = await ctx.daemon.reloadAgent({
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
          build: ctx.buildInfo,
        },
        200,
        true,
      );
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonRes({ error: err.message }, err.status, true);
      }
      return jsonRes(
        { error: err instanceof Error ? err.message : 'Invalid agy-web config' },
        400,
        true,
      );
    }
  }

  // ── agy CLI settings / quota / status ─────────────────────────────────────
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
        return jsonRes(
          { error: err.message, code: 'CONFLICT', revision: err.currentRevision },
          409,
        );
      }
      return errorRes(err, 'Failed to save agy settings');
    }
  }

  if (url.pathname === '/api/agy/quota' && req.method === 'GET') {
    try {
      const force =
        url.searchParams.get('refresh') === '1' || url.searchParams.get('force') === '1';
      return jsonRes(
        await readAgyQuota(ctx.getAgyBin(), {
          force,
          proxy: ctx.proxyOption,
          noProxy: ctx.noProxyOption,
        }),
        200,
        true,
      );
    } catch (err) {
      return errorRes(err, 'Failed to load agy quota');
    }
  }

  if (url.pathname === '/api/agy/status' && req.method === 'GET') {
    try {
      return jsonRes(
        await readAgyStatus(ctx.getAgyBin(), {
          proxy: ctx.proxyOption,
          noProxy: ctx.noProxyOption,
        }),
        200,
        true,
      );
    } catch (err) {
      return errorRes(err, 'Failed to load agy status');
    }
  }

  return null;
}
