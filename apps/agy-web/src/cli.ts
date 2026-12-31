#!/usr/bin/env bun
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, watch as fsWatch } from 'node:fs';
import { chmod, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  getAgyBootstrapStatus,
  installAgyBinary,
} from '../../../packages/server/src/agyBootstrap.js';
import {
  buildAgySubprocessEnv,
  DEFAULT_AGY_APP_DATA_DIR,
  ensureLoopbackNoProxyInProcess,
  findInstalledAgyBinary,
  formatHttpUrl,
  getAgyAppDataDirName,
  getAgyWebConfigPath,
  getAgyWebStateDir,
  getEffectiveProxySummary,
  isLoopbackHost,
  isWildcardHost,
  loadAgyWebConfig,
  resolveAccessibleUrls,
  resolveAgyBinary,
  updateAgyWebConfig,
  validateAgyAppDataDirName,
  validateProxyUrl,
  type AgyWebConfig,
} from '../../../packages/server/src/agyWebConfig.js';
import { formatBuildVersion, getBuildInfo } from '../../../packages/server/src/buildInfo.js';
import { runDaemonServer } from './daemonServer.js';
import { runWebServer } from './webServer.js';

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  const booleanFlags = new Set([
    'help',
    'h',
    'version',
    'v',
    'fg',
    'foreground',
    'all',
    'web-only',
    'no-auth',
    'follow',
    'f',
    'force',
    'embedded',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (booleanFlags.has(key) || !argv[i + 1] || argv[i + 1].startsWith('-')) {
          flags[key] = true;
        } else {
          flags[key] = argv[++i];
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1);
      if (booleanFlags.has(key) || !argv[i + 1] || argv[i + 1].startsWith('-')) {
        flags[key] = true;
      } else {
        flags[key] = argv[++i];
      }
    } else {
      positionals.push(arg);
    }
  }

  const command = positionals[0] ?? 'start';
  return { command, positionals: positionals.slice(1), flags };
}

function flagString(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function flagInt(flags: Record<string, string | boolean>, ...names: string[]): number | undefined {
  const s = flagString(flags, ...names);
  if (!s) return undefined;
  const n = Number.parseInt(s, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port: ${s}`);
  }
  return n;
}

function flagBool(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  return names.some((n) => flags[n] === true);
}

function ensureProbeNoProxy(url: string): void {
  let host = '';
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    // Ignore malformed URL
  }
  ensureLoopbackNoProxyInProcess(host);
}

function getSelfSpawn(subArgs: string[]): { cmd: string; args: string[] } {
  const entry = process.argv[1] ?? '';
  if (
    getBuildInfo().compiled ||
    entry.startsWith('/$bunfs/') ||
    entry.startsWith('B:\\~BUN\\') ||
    entry.startsWith('B:/~BUN/') ||
    !entry
  ) {
    return { cmd: process.execPath, args: subArgs };
  }
  return { cmd: process.execPath, args: [entry, ...subArgs] };
}

function stateFilePath(name: string): string {
  const dir = getAgyWebStateDir();
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

interface PidRecord {
  pid: number;
  host: string;
  port: number;
  startedAt: string;
  authToken?: string;
}

async function readPidRecord(name: string): Promise<PidRecord | null> {
  try {
    const raw = await readFile(stateFilePath(name), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PidRecord>;
    if (typeof parsed.pid === 'number' && parsed.pid > 1) {
      return {
        pid: parsed.pid,
        host: typeof parsed.host === 'string' ? parsed.host : '127.0.0.1',
        port: typeof parsed.port === 'number' ? parsed.port : 0,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
        ...(typeof parsed.authToken === 'string' && parsed.authToken
          ? { authToken: parsed.authToken }
          : {}),
      };
    }
  } catch {}
  return null;
}

async function writePidRecord(name: string, rec: PidRecord): Promise<void> {
  const target = stateFilePath(name);
  await writeFile(target, JSON.stringify(rec, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  if (process.platform !== 'win32') {
    await chmod(target, 0o600).catch(() => {});
  }
}

async function removePidRecord(name: string): Promise<void> {
  await rm(stateFilePath(name), { force: true });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function probeBaseUrl(host: string, port: number): string {
  return formatHttpUrl(isWildcardHost(host) ? '127.0.0.1' : host, port);
}

async function stopPid(name: string, label: string): Promise<boolean> {
  const rec = await readPidRecord(name);
  if (!rec) return false;
  if (!isPidAlive(rec.pid)) {
    await removePidRecord(name);
    return false;
  }

  // Try cross-platform graceful shutdown first (works cleanly on Windows & POSIX).
  if (rec.port > 0) {
    const shutdownUrl = `${probeBaseUrl(rec.host, rec.port)}/internal/shutdown`;
    ensureProbeNoProxy(shutdownUrl);
    try {
      const headers: Record<string, string> = {};
      const token =
        rec.authToken ||
        process.env.AGY_WEB_AUTH_TOKEN?.trim() ||
        (await loadAgyWebConfig()).authToken?.trim();
      if (token) headers.Authorization = `Bearer ${token}`;
      await fetch(shutdownUrl, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      // Fall back to OS signal/taskkill below
    }
  }

  for (let i = 0; i < 20; i++) {
    await Bun.sleep(100);
    if (!isPidAlive(rec.pid)) {
      await removePidRecord(name);
      console.log(`[agy-web] stopped ${label} (pid ${rec.pid})`);
      return true;
    }
  }

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(rec.pid), '/T', '/F'], { windowsHide: true });
    await Bun.sleep(200);
    await removePidRecord(name);
    console.log(`[agy-web] stopped ${label} (pid ${rec.pid})`);
    return true;
  }

  try {
    process.kill(rec.pid, 'SIGTERM');
  } catch {
    await removePidRecord(name);
    return false;
  }
  for (let i = 0; i < 30; i++) {
    await Bun.sleep(100);
    if (!isPidAlive(rec.pid)) {
      await removePidRecord(name);
      console.log(`[agy-web] stopped ${label} (pid ${rec.pid})`);
      return true;
    }
  }
  try {
    process.kill(rec.pid, 'SIGKILL');
  } catch {}
  await removePidRecord(name);
  console.log(`[agy-web] force-stopped ${label} (pid ${rec.pid})`);
  return true;
}

async function waitForHealth(
  url: string,
  timeoutMs = 15_000,
  authToken?: string,
  child?: ReturnType<typeof spawn>,
): Promise<Record<string, unknown> | null> {
  ensureProbeNoProxy(url);
  const headers: Record<string, string> = {};
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return null;
    }
    try {
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(1500) });
      if (resp.ok) {
        if (child && (child.exitCode !== null || child.signalCode !== null)) {
          return null;
        }
        return (await resp.json()) as Record<string, unknown>;
      }
    } catch {}
    await Bun.sleep(200);
  }
  return null;
}

function spawnDetached(
  subArgs: string[],
  logFile: string,
  envOverrides?: Record<string, string>,
): number {
  const { cmd, args } = getSelfSpawn(subArgs);
  const fd = openSync(logFile, 'a');
  try {
    const child = spawn(cmd, args, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
    });
    child.unref();
    if (!child.pid) throw new Error(`Failed to spawn ${cmd} ${args.join(' ')}`);
    return child.pid;
  } finally {
    closeSync(fd);
  }
}

function printHelp(): void {
  console.log(`AGY Web v${formatBuildVersion()} — Unofficial Web UI for Google Antigravity (agy)

Usage:
  agy-web [start] [options]        Start background daemon + web server
  agy-web start --fg [options]     Run daemon + web server in foreground
  agy-web stop [--all]             Stop web server (--all also stops daemon/agy)
  agy-web restart [--all]          Restart web server (--all also restarts daemon)
  agy-web status                   Show running status, ports, active sessions & proxy
  agy-web logs [web|daemon] [-f]   Show service logs
  agy-web config [show|set|unset]  View or update agy-web config.json
  agy-web install-agy              Download & install official agy binary (honors proxy)
  agy-web doctor                   Check agy binary, auth status, proxy & runtime health

Single-process foreground launchers (for svcctl / systemd / Docker):
  agy-web serve-daemon [options]   Run only the persistent agy acp bridge daemon
  agy-web serve-web [options]      Run only the Web/API server

Options:
  --host <addr>          Web listen host (default: 127.0.0.1)
  --port <num>           Web listen port (default: 31004)
  --daemon-host <addr>   Daemon listen host (default: 127.0.0.1)
  --daemon-port <num>    Daemon listen port (default: 31006)
  --daemon-url <url>     Upstream daemon URL for serve-web (omit for single-process embedded)
  --agy <path>           Path to agy binary (auto-detected if omitted)
  --app-data-dir <name>  Isolated profile dir under ~/.gemini/ (default: antigravity-cli)
  --cwd <dir>            Default workspace directory (default: $HOME)
  --proxy <url>          Outbound proxy for agy (http://, https://, socks5://)
  --no-proxy <list>      Extra comma-separated NO_PROXY hosts
  --token <secret>       Access token (auto-generated when binding non-loopback)
  --no-auth              Disable built-in token authentication
  --static-dir <dir>     Override static frontend asset directory (dev mode)
  -v, --version          Print version
  -h, --help             Show this help`);
}

async function resolveRuntimeParams(flags: Record<string, string | boolean>) {
  const cfg = await loadAgyWebConfig();
  const host =
    flagString(flags, 'host') ||
    process.env.AGY_WEB_HOST?.trim() ||
    cfg.host ||
    '127.0.0.1';
  const port =
    flagInt(flags, 'port', 'p') ??
    (parseInt(process.env.AGY_WEB_PORT ?? '', 10) || cfg.port || 31004);
  const daemonHost =
    flagString(flags, 'daemon-host') ||
    process.env.AGY_WEB_DAEMON_HOST?.trim() ||
    cfg.daemonHost ||
    '127.0.0.1';
  const daemonPort =
    flagInt(flags, 'daemon-port') ??
    (parseInt(process.env.AGY_WEB_DAEMON_PORT ?? '', 10) || cfg.daemonPort || 31006);
  const explicitAgyBin = flagString(flags, 'agy', 'agy-bin');
  const agyBin = resolveAgyBinary(explicitAgyBin ?? cfg.agyBin);
  const explicitAppDataDir = flagString(flags, 'app-data-dir');
  const appDataDir = getAgyAppDataDirName(
    explicitAppDataDir ? validateAgyAppDataDirName(explicitAppDataDir) : cfg.appDataDir,
  );
  const cwd = flagString(flags, 'cwd') || process.env.AGY_WEB_CWD?.trim() || cfg.cwd || homedir();
  const proxyRaw = flagString(flags, 'proxy');
  const proxy = proxyRaw ? validateProxyUrl(proxyRaw) : undefined;
  const noProxy = flagString(flags, 'no-proxy');
  const token = flagString(flags, 'token');
  const noAuth = flagBool(flags, 'no-auth');
  const staticDir = flagString(flags, 'static-dir');
  return {
    cfg,
    host,
    port,
    daemonHost,
    daemonPort,
    explicitAgyBin,
    agyBin,
    appDataDir,
    cwd,
    proxy,
    noProxy,
    token,
    noAuth,
    staticDir,
  };
}

async function handleStart(flags: Record<string, string | boolean>): Promise<void> {
  const params = await resolveRuntimeParams(flags);
  const foreground = flagBool(flags, 'fg', 'foreground');
  const daemonUrl = probeBaseUrl(params.daemonHost, params.daemonPort);
  const webProbeUrl = probeBaseUrl(params.host, params.port);

  // Resolve effective auth token up-front so CLI health/shutdown probes work
  // seamlessly when binding to a specific LAN/Tailscale IP (auto-auth mode).
  let effectiveAuthToken: string | undefined;
  if (!params.noAuth && process.env.AGY_WEB_NO_AUTH !== '1') {
    const configured =
      params.token?.trim() ||
      process.env.AGY_WEB_AUTH_TOKEN?.trim() ||
      params.cfg.authToken?.trim() ||
      '';
    if (configured) {
      effectiveAuthToken = configured;
    } else if (!isLoopbackHost(params.host)) {
      effectiveAuthToken = randomBytes(24).toString('hex');
    }
  }
  const webEnvOverrides = effectiveAuthToken
    ? { AGY_WEB_AUTH_TOKEN: effectiveAuthToken }
    : undefined;

  const commonDaemonArgs = [
    'serve-daemon',
    '--daemon-host',
    params.daemonHost,
    '--daemon-port',
    String(params.daemonPort),
    ...(params.explicitAgyBin ? ['--agy', params.explicitAgyBin] : []),
    ...(params.appDataDir !== DEFAULT_AGY_APP_DATA_DIR
      ? ['--app-data-dir', params.appDataDir]
      : []),
    '--cwd',
    params.cwd,
    ...(params.proxy ? ['--proxy', params.proxy] : []),
    ...(params.noProxy ? ['--no-proxy', params.noProxy] : []),
  ];
  const commonWebArgs = [
    'serve-web',
    '--host',
    params.host,
    '--port',
    String(params.port),
    '--daemon-url',
    daemonUrl,
    ...(params.explicitAgyBin ? ['--agy', params.explicitAgyBin] : []),
    ...(params.appDataDir !== DEFAULT_AGY_APP_DATA_DIR
      ? ['--app-data-dir', params.appDataDir]
      : []),
    '--cwd',
    params.cwd,
    ...(params.proxy ? ['--proxy', params.proxy] : []),
    ...(params.noProxy ? ['--no-proxy', params.noProxy] : []),
    ...(params.noAuth ? ['--no-auth'] : []),
    ...(params.staticDir ? ['--static-dir', params.staticDir] : []),
  ];

  if (foreground) {
    const { cmd: dCmd, args: dArgs } = getSelfSpawn(commonDaemonArgs);
    const { cmd: wCmd, args: wArgs } = getSelfSpawn(commonWebArgs);
    const daemonChild = spawn(dCmd, dArgs, { stdio: 'inherit', env: process.env });
    const daemonReady = await waitForHealth(`${daemonUrl}/healthz`, 15_000, undefined, daemonChild);
    if (!daemonReady) {
      if (daemonChild.exitCode === null && daemonChild.signalCode === null) {
        if (process.platform === 'win32' && daemonChild.pid) {
          spawnSync('taskkill', ['/PID', String(daemonChild.pid), '/T', '/F'], { windowsHide: true });
        } else {
          daemonChild.kill('SIGTERM');
        }
      }
      throw new Error(`agy-web-daemon failed to become healthy on ${daemonUrl}`);
    }
    const webChild = spawn(wCmd, wArgs, {
      stdio: 'inherit',
      env: webEnvOverrides ? { ...process.env, ...webEnvOverrides } : process.env,
    });
    const waitChildExit = (child: ReturnType<typeof spawn>, timeoutMs: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.off('exit', finish);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        child.once('exit', finish);
      });

    let cleanupPromise: Promise<void> | null = null;
    const cleanup = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        ensureProbeNoProxy(`${webProbeUrl}/internal/shutdown`);
        ensureProbeNoProxy(`${daemonUrl}/internal/shutdown`);
        const webHeaders: Record<string, string> = {};
        if (effectiveAuthToken) webHeaders.Authorization = `Bearer ${effectiveAuthToken}`;
        await Promise.allSettled([
          fetch(`${webProbeUrl}/internal/shutdown`, {
            method: 'POST',
            headers: webHeaders,
            signal: AbortSignal.timeout(1200),
          }),
          fetch(`${daemonUrl}/internal/shutdown`, {
            method: 'POST',
            signal: AbortSignal.timeout(1200),
          }),
        ]);
        if (process.platform !== 'win32') {
          if (webChild.exitCode === null) {
            try { webChild.kill('SIGTERM'); } catch {}
          }
          if (daemonChild.exitCode === null) {
            try { daemonChild.kill('SIGTERM'); } catch {}
          }
        }
        await Promise.all([
          waitChildExit(webChild, 2500),
          waitChildExit(daemonChild, 2500),
        ]);
        if (process.platform === 'win32') {
          if (webChild.pid && webChild.exitCode === null) {
            spawnSync('taskkill', ['/PID', String(webChild.pid), '/T', '/F'], { windowsHide: true });
          }
          if (daemonChild.pid && daemonChild.exitCode === null) {
            spawnSync('taskkill', ['/PID', String(daemonChild.pid), '/T', '/F'], { windowsHide: true });
          }
        } else {
          if (webChild.exitCode === null) {
            try { webChild.kill('SIGKILL'); } catch {}
          }
          if (daemonChild.exitCode === null) {
            try { daemonChild.kill('SIGKILL'); } catch {}
          }
        }
      })();
      return cleanupPromise;
    };
    const onSignal = () => {
      void cleanup();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      await new Promise<void>((resolve) => {
        webChild.once('exit', () => resolve());
      });
      await cleanup();
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    return;
  }

  // Background mode: ensure daemon is running (preserve existing live daemon!)
  let daemonRec = await readPidRecord('daemon.pid');
  let daemonAlive = Boolean(daemonRec && isPidAlive(daemonRec.pid));
  if (!daemonAlive) {
    const existingHealth = await waitForHealth(`${daemonUrl}/healthz`, 600);
    if (existingHealth) {
      const expectedPlatform = getBuildInfo().platform;
      const actualPlatform =
        typeof existingHealth.platform === 'string' ? existingHealth.platform : 'unknown';
      if (existingHealth.service !== 'agy-web-daemon' || actualPlatform !== expectedPlatform) {
        throw new Error(
          `Port ${params.daemonPort} is already serving a daemon from another environment (expected agy-web-daemon on ${expectedPlatform}, got ${String(existingHealth.service ?? 'unknown')} on ${actualPlatform}, e.g. WSL2 localhost forwarding). Choose a different --daemon-port.`,
        );
      }
      daemonAlive = true;
      console.log(`[agy-web] reusing running agy-web-daemon (${daemonUrl})`);
    } else {
      const logPath = stateFilePath('daemon.log');
      const pid = spawnDetached(commonDaemonArgs, logPath);
      daemonRec = {
        pid,
        host: params.daemonHost,
        port: params.daemonPort,
        startedAt: new Date().toISOString(),
      };
      await writePidRecord('daemon.pid', daemonRec);
      const ok = await waitForHealth(`${daemonUrl}/healthz`, 15_000);
      if (!ok) {
        await stopPid('daemon.pid', 'agy-web-daemon');
        throw new Error(`agy-web-daemon failed to start (check ${logPath})`);
      }
      daemonAlive = true;
      console.log(`[agy-web] started agy-web-daemon (pid ${pid}, ${daemonUrl})`);
    }
  } else if (daemonRec) {
    console.log(`[agy-web] reusing running agy-web-daemon (pid ${daemonRec.pid}, ${daemonUrl})`);
  }

  // Ensure web server is running
  const webRec = await readPidRecord('web.pid');
  if (webRec && isPidAlive(webRec.pid)) {
    const { localUrl, networkUrls } = resolveAccessibleUrls(webRec.host, webRec.port);
    const displayUrl = [localUrl, ...networkUrls].filter(Boolean).join(', ');
    console.log(`[agy-web] web server already running (pid ${webRec.pid}, ${displayUrl})`);
    return;
  }

  const webLog = stateFilePath('web.log');
  const webPid = spawnDetached(commonWebArgs, webLog, webEnvOverrides);
  await writePidRecord('web.pid', {
    pid: webPid,
    host: params.host,
    port: params.port,
    startedAt: new Date().toISOString(),
    ...(effectiveAuthToken ? { authToken: effectiveAuthToken } : {}),
  });
  const health = await waitForHealth(`${webProbeUrl}/api/health`, 15_000, effectiveAuthToken);
  if (!health) {
    await stopPid('web.pid', 'agy-web');
    throw new Error(`agy-web failed to start (check ${webLog})`);
  }
  const { localUrl, networkUrls } = resolveAccessibleUrls(params.host, params.port);
  console.log(`[agy-web] started agy-web (pid ${webPid})`);
  if (localUrl) {
    console.log(`[agy-web] open: ${localUrl}`);
    for (const url of networkUrls) {
      console.log(`[agy-web] network: ${url}`);
    }
  } else {
    for (const url of networkUrls) {
      console.log(`[agy-web] open: ${url}`);
    }
  }
  if (effectiveAuthToken) {
    console.log(`[agy-web] auth token: ${effectiveAuthToken}`);
  }
}

async function handleStatus(flags: Record<string, string | boolean>): Promise<void> {
  const params = await resolveRuntimeParams(flags);
  const proxySummary = getEffectiveProxySummary(params.cfg, params.proxy);
  const webRec = await readPidRecord('web.pid');
  const daemonRec = await readPidRecord('daemon.pid');

  const webPort = webRec?.port || params.port;
  const webHost = webRec?.host || params.host;
  const daemonPort = daemonRec?.port || params.daemonPort;
  const daemonHost = daemonRec?.host || params.daemonHost;
  const webToken =
    webRec?.authToken ||
    params.token?.trim() ||
    process.env.AGY_WEB_AUTH_TOKEN?.trim() ||
    params.cfg.authToken?.trim();

  const webHealth = await waitForHealth(`${probeBaseUrl(webHost, webPort)}/api/health`, 1000, webToken);
  const daemonHealth = await waitForHealth(`${probeBaseUrl(daemonHost, daemonPort)}/healthz`, 1000);

  console.log(`AGY Web v${formatBuildVersion()}`);
  console.log(`  config:       ${getAgyWebConfigPath()}`);
  console.log(`  agy binary:   ${params.agyBin}`);
  console.log(
    `  proxy:        ${proxySummary.effectiveProxy || '(none)'}${proxySummary.source !== 'none' ? ` [${proxySummary.source}]` : ''}`,
  );
  const webBuildTag =
    typeof webHealth?.version === 'string' && typeof webHealth?.commit === 'string'
      ? ` [${webHealth.version}/${webHealth.commit}]`
      : '';
  const webUrls = resolveAccessibleUrls(webHost, webPort);
  const webDisplayUrls = isWildcardHost(webHost)
    ? [formatHttpUrl(webHost, webPort), ...webUrls.networkUrls].join(', ')
    : formatHttpUrl(webHost, webPort);
  console.log(
    `  web:          ${webHealth ? 'running' : 'stopped'}${webRec && isPidAlive(webRec.pid) ? ` (pid ${webRec.pid})` : ''}  ${webDisplayUrls}${webBuildTag}`,
  );
  const activeSessions = Array.isArray(daemonHealth?.activePromptSessions)
    ? daemonHealth.activePromptSessions.length
    : 0;
  const daemonBuildTag =
    typeof daemonHealth?.version === 'string' && typeof daemonHealth?.commit === 'string'
      ? `, build=${daemonHealth.version}/${daemonHealth.commit}`
      : '';
  console.log(
    `  daemon:       ${daemonHealth ? 'running' : 'stopped'}${daemonRec && isPidAlive(daemonRec.pid) ? ` (pid ${daemonRec.pid})` : ''}  http://${daemonHost}:${daemonPort}${daemonHealth ? ` (agy pid=${daemonHealth.agentPid ?? 'idle'}, activeTurns=${activeSessions}${daemonBuildTag})` : ''}`,
  );
}

async function handleConfig(positionals: string[]): Promise<void> {
  const action = positionals[0] ?? 'show';
  const allowedKeys = new Set<keyof AgyWebConfig>([
    'host',
    'port',
    'daemonHost',
    'daemonPort',
    'agyBin',
    'cwd',
    'proxy',
    'noProxy',
    'authToken',
  ]);

  if (action === 'show') {
    const cfg = await loadAgyWebConfig();
    const summary = getEffectiveProxySummary(cfg);
    console.log(`Config file: ${getAgyWebConfigPath()}`);
    console.log(JSON.stringify({ ...cfg, effectiveProxy: summary.effectiveProxy, proxySource: summary.source }, null, 2));
    return;
  }

  if (action === 'set') {
    const key = positionals[1] as keyof AgyWebConfig | undefined;
    const rawVal = positionals[2];
    if (!key || rawVal === undefined || !allowedKeys.has(key)) {
      throw new Error(
        `Usage: agy-web config set <${Array.from(allowedKeys).join('|')}> <value>`,
      );
    }
    const patch: Record<string, string | number> = {};
    if (key === 'port' || key === 'daemonPort') {
      const n = Number.parseInt(rawVal, 10);
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid port: ${rawVal}`);
      patch[key] = n;
    } else if (key === 'proxy') {
      patch[key] = validateProxyUrl(rawVal);
    } else {
      patch[key] = rawVal;
    }
    const saved = await updateAgyWebConfig(patch);
    console.log(`Saved ${key} in ${getAgyWebConfigPath()}`);
    if (key === 'proxy' || key === 'noProxy' || key === 'agyBin') {
      console.log('Note: restart daemon (`agy-web restart --all`) to apply to running agy acp.');
    }
    console.log(JSON.stringify(saved, null, 2));
    return;
  }

  if (action === 'unset') {
    const key = positionals[1] as keyof AgyWebConfig | undefined;
    if (!key || !allowedKeys.has(key)) {
      throw new Error(`Usage: agy-web config unset <${Array.from(allowedKeys).join('|')}>`);
    }
    const saved = await updateAgyWebConfig({ [key]: null });
    console.log(`Removed ${key} from ${getAgyWebConfigPath()}`);
    console.log(JSON.stringify(saved, null, 2));
    return;
  }

  throw new Error(`Unknown config subcommand: ${action} (expected show, set, or unset)`);
}

async function handleLogs(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const target = positionals[0] === 'daemon' ? 'daemon.log' : 'web.log';
  const filePath = stateFilePath(target);
  if (!existsSync(filePath)) {
    console.log(`No log file yet at ${filePath}`);
    return;
  }
  const lineCount = Math.max(1, Number.parseInt(flagString(flags, 'n') ?? '80', 10) || 80);
  const follow = flagBool(flags, 'f', 'follow');

  const initialText = await readFile(filePath, 'utf-8');
  const lines = initialText.split(/\r?\n/);
  const tailLines = lines.slice(Math.max(0, lines.length - lineCount - 1)).join('\n');
  if (tailLines) process.stdout.write(tailLines + (tailLines.endsWith('\n') ? '' : '\n'));
  if (!follow) return;

  let offset = (await stat(filePath)).size;
  const readAppended = async () => {
    try {
      const info = await stat(filePath);
      if (info.size < offset) offset = 0;
      if (info.size === offset) return;
      const len = info.size - offset;
      const fh = await open(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        offset += bytesRead;
        if (bytesRead > 0) process.stdout.write(buf.subarray(0, bytesRead));
      } finally {
        await fh.close();
      }
    } catch {
      // Ignore transient rotation
    }
  };

  const watcher = fsWatch(filePath, () => {
    void readAppended();
  });
  const pollTimer = setInterval(() => void readAppended(), 1000);
  await new Promise<void>((resolve) => {
    const stop = () => {
      watcher.close();
      clearInterval(pollTimer);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

async function handleInstallAgy(flags: Record<string, string | boolean>): Promise<void> {
  const params = await resolveRuntimeParams(flags);
  const force = flagBool(flags, 'force');
  const targetPath = flagString(flags, 'dir')
    ? join(flagString(flags, 'dir')!, process.platform === 'win32' ? 'agy.exe' : 'agy')
    : undefined;
  let lastPct = -1;
  const unsub = (await import('../../../packages/server/src/agyBootstrap.js')).subscribeAgyInstallProgress((p) => {
    if (p.state === 'downloading' && p.percent !== lastPct) {
      lastPct = p.percent;
      const mb = (p.downloadedBytes / (1024 * 1024)).toFixed(1);
      const totalMb = p.totalBytes > 0 ? ` / ${(p.totalBytes / (1024 * 1024)).toFixed(1)} MiB` : '';
      process.stdout.write(`\r[agy-web] downloading ${p.version ?? 'agy'}: ${p.percent}% (${mb}${totalMb})   `);
    } else if (p.state === 'verifying' || p.state === 'fetching_manifest') {
      process.stdout.write(`\n[agy-web] ${p.message}\n`);
    }
  });
  try {
    const done = await installAgyBinary({
      targetPath,
      force,
      proxy: params.proxy,
      noProxy: params.noProxy,
    });
    process.stdout.write(`\n[agy-web] ${done.message}\n`);
  } finally {
    unsub();
  }
}

async function handleDoctor(flags: Record<string, string | boolean>): Promise<void> {
  const params = await resolveRuntimeParams(flags);
  const proxySummary = getEffectiveProxySummary(params.cfg, params.proxy);
  const configuredAgyBin = params.explicitAgyBin ?? params.cfg.agyBin;
  const installed = findInstalledAgyBinary(configuredAgyBin);
  const boot = await getAgyBootstrapStatus({
    agyBin: configuredAgyBin,
    proxy: params.proxy,
    noProxy: params.noProxy,
  });
  console.log(`AGY Web Doctor v${formatBuildVersion()} (${process.platform}/${process.arch})`);
  console.log(`  config path:    ${getAgyWebConfigPath()}`);
  console.log(`  state dir:      ${getAgyWebStateDir()}`);
  console.log(`  agy binary:     ${installed ?? `(not installed — run \`agy-web install-agy\` or open Web UI)`}`);
  if (boot.version) {
    console.log(`  agy version:    ${boot.version}`);
  }
  console.log(
    `  auth status:    ${boot.authenticated ? `signed in${boot.account ? ` as ${boot.account}` : ''}${boot.method ? ` (${boot.method})` : ''}` : 'not signed in'}`,
  );
  console.log(
    `  proxy:          ${proxySummary.effectiveProxy || '(direct)'}${proxySummary.source !== 'none' ? ` [${proxySummary.source}]` : ''}`,
  );
  console.log(`  no_proxy:       ${proxySummary.noProxy}`);

  if (installed && boot.authenticated) {
    const probe = spawnSync(installed, ['usage', '--json'], {
      encoding: 'utf-8',
      timeout: 12_000,
      windowsHide: true,
      env: buildAgySubprocessEnv({ proxy: proxySummary.effectiveProxy || undefined, noProxy: proxySummary.noProxy }),
    });
    console.log(
      `  upstream check: ${probe.status === 0 ? 'OK (reached Google Antigravity API)' : `FAILED (exit ${probe.status}: ${(probe.stderr || probe.stdout || '').trim().slice(0, 160)})`}`,
    );
  }
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseCliArgs(process.argv.slice(2));
  if (flagBool(flags, 'version', 'v')) {
    const info = getBuildInfo();
    console.log(`agy-web ${formatBuildVersion(info)} [${info.platform}]`);
    return;
  }
  if (flagBool(flags, 'help', 'h') || command === 'help') {
    printHelp();
    return;
  }

  switch (command) {
    case 'start':
      await handleStart(flags);
      break;
    case 'stop': {
      const stopAll = flagBool(flags, 'all');
      const stoppedWeb = await stopPid('web.pid', 'agy-web');
      let stoppedDaemon = false;
      if (stopAll) {
        stoppedDaemon = await stopPid('daemon.pid', 'agy-web-daemon');
      }
      if (!stoppedWeb && !stoppedDaemon) {
        console.log('[agy-web] nothing running');
      } else if (!stopAll) {
        console.log('[agy-web] daemon kept running so active agy sessions continue (use --all to stop daemon too)');
      }
      break;
    }
    case 'restart': {
      const restartAll = flagBool(flags, 'all');
      await stopPid('web.pid', 'agy-web');
      if (restartAll) {
        await stopPid('daemon.pid', 'agy-web-daemon');
      }
      await handleStart(flags);
      break;
    }
    case 'status':
      await handleStatus(flags);
      break;
    case 'logs':
      await handleLogs(positionals, flags);
      break;
    case 'config':
      await handleConfig(positionals);
      break;
    case 'install-agy':
      await handleInstallAgy(flags);
      break;
    case 'doctor':
      await handleDoctor(flags);
      break;
    case 'serve-daemon': {
      const proxyRaw = flagString(flags, 'proxy');
      await runDaemonServer({
        host: flagString(flags, 'daemon-host', 'host'),
        port: flagInt(flags, 'daemon-port', 'port', 'p'),
        agyBin: flagString(flags, 'agy', 'agy-bin'),
        appDataDir: flagString(flags, 'app-data-dir'),
        cwd: flagString(flags, 'cwd'),
        proxy: proxyRaw ? validateProxyUrl(proxyRaw) : undefined,
        noProxy: flagString(flags, 'no-proxy'),
      });
      break;
    }
    case 'serve-web': {
      const proxyRaw = flagString(flags, 'proxy');
      await runWebServer({
        host: flagString(flags, 'host'),
        port: flagInt(flags, 'port', 'p'),
        daemonUrl: flagBool(flags, 'embedded') ? '' : flagString(flags, 'daemon-url'),
        agyBin: flagString(flags, 'agy', 'agy-bin'),
        appDataDir: flagString(flags, 'app-data-dir'),
        cwd: flagString(flags, 'cwd'),
        staticDir: flagString(flags, 'static-dir'),
        proxy: proxyRaw ? validateProxyUrl(proxyRaw) : undefined,
        noProxy: flagString(flags, 'no-proxy'),
        authToken: flagString(flags, 'token'),
        noAuth: flagBool(flags, 'no-auth'),
      });
      break;
    }
    default:
      console.error(`Unknown command: ${command}\n`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[agy-web] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
