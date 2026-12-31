import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  statSync,
} from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { LocalServiceConfig } from './configStore';

export interface ResolvedLauncher {
  command: string;
  prefixArgs: string[];
  source: 'explicit' | 'bundled' | 'repo-dist' | 'repo-source' | 'path';
  displayPath: string;
}

export interface ResolveLauncherOptions {
  explicitBinaryPath?: string;
  resourcesPath?: string;
  repoRoot?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export interface HealthProbeResult {
  reachable: boolean;
  authRequired: boolean;
  status?: number;
  service?: string;
  platform?: string;
  instanceId?: string;
  version?: string;
  commit?: string;
  error?: string;
}

export const DESKTOP_ISOLATED_APP_DATA_DIR = 'agy-web-desktop';

export interface LocalBackendRecord {
  instanceId: string;
  daemonPid: number;
  daemonPort: number;
  webPid: number;
  webPort: number;
  authToken: string;
  appDataDir: string;
  startedAt: string;
  binaryPath: string;
}

export interface EnsureLocalBackendResult {
  ok: boolean;
  record?: LocalBackendRecord;
  url?: string;
  reusedDaemon?: boolean;
  reusedWeb?: boolean;
  error?: string;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(
  names: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  const pathEnv = env.PATH ?? env.Path ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function findFreeLoopbackPort(exclude?: ReadonlySet<number>): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const chosen = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((err) => {
          if (err) reject(err);
          else if (!chosen) reject(new Error('Failed to allocate a free loopback port'));
          else resolve(chosen);
        });
      });
    });
    if (!exclude?.has(port)) return port;
  }
  throw new Error('Failed to allocate a distinct free loopback port');
}

export function getPrivateBackendDir(configDir: string): string {
  return join(configDir, 'local-backend');
}

export function getLocalBackendRecordPath(configDir: string): string {
  return join(getPrivateBackendDir(configDir), 'processes.json');
}

export function getLocalBackendLogsDir(configDir: string): string {
  return join(getPrivateBackendDir(configDir), 'logs');
}

function getLocalBackendStateDir(configDir: string): string {
  return join(getPrivateBackendDir(configDir), 'state');
}

export function resolveAgyWebLauncher(opts: ResolveLauncherOptions = {}): ResolvedLauncher | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exeName = platform === 'win32' ? 'agy-web.exe' : 'agy-web';

  const explicit = opts.explicitBinaryPath?.trim();
  if (explicit) {
    if (isExecutableFile(explicit, platform)) {
      return {
        command: explicit,
        prefixArgs: [],
        source: 'explicit',
        displayPath: explicit,
      };
    }
    return null;
  }

  if (opts.resourcesPath) {
    const bundled = join(opts.resourcesPath, 'bin', exeName);
    if (isExecutableFile(bundled, platform)) {
      return {
        command: bundled,
        prefixArgs: [],
        source: 'bundled',
        displayPath: bundled,
      };
    }
  }

  if (opts.repoRoot) {
    const repoDist = join(opts.repoRoot, 'dist', exeName);
    if (isExecutableFile(repoDist, platform)) {
      return {
        command: repoDist,
        prefixArgs: [],
        source: 'repo-dist',
        displayPath: repoDist,
      };
    }

    const cliEntry = join(opts.repoRoot, 'apps', 'agy-web', 'src', 'cli.ts');
    if (existsSync(cliEntry)) {
      const bunBin =
        findInPath(platform === 'win32' ? ['bun.exe', 'bun'] : ['bun'], platform, env) ||
        (() => {
          const fallback = join(
            homedir(),
            '.bun',
            'bin',
            platform === 'win32' ? 'bun.exe' : 'bun',
          );
          return isExecutableFile(fallback, platform) ? fallback : null;
        })();
      if (bunBin) {
        return {
          command: bunBin,
          prefixArgs: [cliEntry],
          source: 'repo-source',
          displayPath: `${bunBin} ${cliEntry}`,
        };
      }
    }
  }

  const pathBin = findInPath(
    platform === 'win32' ? ['agy-web.exe', 'agy-web.cmd', 'agy-web'] : ['agy-web'],
    platform,
    env,
  );
  if (pathBin) {
    return {
      command: pathBin,
      prefixArgs: [],
      source: 'path',
      displayPath: pathBin,
    };
  }

  return null;
}

export function resolveEffectiveAppDataDir(cfg: LocalServiceConfig): string {
  return cfg.isolateSessions === false ? '' : DESKTOP_ISOLATED_APP_DATA_DIR;
}

export function buildServeDaemonArgs(port: number, cfg: LocalServiceConfig): string[] {
  const args = [
    'serve-daemon',
    '--daemon-host',
    '127.0.0.1',
    '--daemon-port',
    String(port),
  ];
  const appDataDir = resolveEffectiveAppDataDir(cfg);
  if (appDataDir) {
    args.push('--app-data-dir', appDataDir);
  }
  if (cfg.cwd?.trim()) {
    args.push('--cwd', cfg.cwd.trim());
  }
  return args;
}

export function buildServeWebArgs(
  port: number,
  daemonPort: number,
  cfg: LocalServiceConfig,
): string[] {
  const args = [
    'serve-web',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--daemon-url',
    `http://127.0.0.1:${daemonPort}`,
  ];
  const appDataDir = resolveEffectiveAppDataDir(cfg);
  if (appDataDir) {
    args.push('--app-data-dir', appDataDir);
  }
  if (cfg.cwd?.trim()) {
    args.push('--cwd', cfg.cwd.trim());
  }
  return args;
}

export async function probeServerHealth(
  baseUrl: string,
  opts?: { authToken?: string; path?: '/api/health' | '/healthz'; timeoutMs?: number },
): Promise<HealthProbeResult> {
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const endpoint = opts?.path ?? '/api/health';
  const timeoutMs = opts?.timeoutMs ?? 2500;
  const headers: Record<string, string> = {};
  if (opts?.authToken?.trim()) {
    headers.Authorization = `Bearer ${opts.authToken.trim()}`;
  }
  try {
    const resp = await fetch(`${cleanUrl}${endpoint}`, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status === 401 || resp.status === 302) {
      return { reachable: true, authRequired: true, status: resp.status };
    }
    if (resp.ok) {
      const data = (await resp.json().catch(() => null)) as {
        service?: unknown;
        platform?: unknown;
        instanceId?: unknown;
        version?: unknown;
        commit?: unknown;
      } | null;
      return {
        reachable: true,
        authRequired: false,
        status: resp.status,
        ...(typeof data?.service === 'string' ? { service: data.service } : {}),
        ...(typeof data?.platform === 'string' ? { platform: data.platform } : {}),
        ...(typeof data?.instanceId === 'string' ? { instanceId: data.instanceId } : {}),
        ...(typeof data?.version === 'string' ? { version: data.version } : {}),
        ...(typeof data?.commit === 'string' ? { commit: data.commit } : {}),
      };
    }
    return {
      reachable: false,
      authRequired: false,
      status: resp.status,
      error: `HTTP ${resp.status}`,
    };
  } catch (err) {
    return {
      reachable: false,
      authRequired: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function readLocalBackendRecord(
  configDir: string,
): Promise<LocalBackendRecord | null> {
  try {
    const raw = await readFile(getLocalBackendRecordPath(configDir), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<LocalBackendRecord>;
    if (
      typeof parsed.instanceId !== 'string' ||
      !parsed.instanceId ||
      typeof parsed.daemonPid !== 'number' ||
      typeof parsed.daemonPort !== 'number' ||
      typeof parsed.webPid !== 'number' ||
      typeof parsed.webPort !== 'number' ||
      typeof parsed.authToken !== 'string' ||
      !parsed.authToken
    ) {
      return null;
    }
    return {
      instanceId: parsed.instanceId,
      daemonPid: parsed.daemonPid,
      daemonPort: parsed.daemonPort,
      webPid: parsed.webPid,
      webPort: parsed.webPort,
      authToken: parsed.authToken,
      appDataDir: typeof parsed.appDataDir === 'string' ? parsed.appDataDir : '',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      binaryPath: typeof parsed.binaryPath === 'string' ? parsed.binaryPath : '',
    };
  } catch {
    return null;
  }
}

async function writeLocalBackendRecord(
  configDir: string,
  rec: LocalBackendRecord,
): Promise<void> {
  const target = getLocalBackendRecordPath(configDir);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(rec, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  await rename(tmp, target);
  if (process.platform !== 'win32') {
    await chmod(target, 0o600).catch(() => {});
  }
}

async function removeLocalBackendRecord(configDir: string): Promise<void> {
  await rm(getLocalBackendRecordPath(configDir), { force: true });
}

function expectedPlatformTag(): string {
  return `${process.platform}/${process.arch}`;
}

export function isOwnedDaemonHealthy(
  health: HealthProbeResult,
  instanceId: string,
  expectedPlatform: string = expectedPlatformTag(),
): boolean {
  return (
    health.reachable &&
    !health.authRequired &&
    health.service === 'agy-web-daemon' &&
    health.instanceId === instanceId &&
    health.platform === expectedPlatform
  );
}

export function isOwnedWebHealthy(
  health: HealthProbeResult,
  instanceId: string,
  expectedPlatform: string = expectedPlatformTag(),
): boolean {
  return (
    health.reachable &&
    !health.authRequired &&
    health.service === 'agy-web' &&
    health.instanceId === instanceId &&
    health.platform === expectedPlatform
  );
}

function buildChildEnv(
  configDir: string,
  instanceId: string,
  appDataDir: string,
  authToken?: string,
): NodeJS.ProcessEnv {
  const stateDir = getLocalBackendStateDir(configDir);
  mkdirSync(stateDir, { recursive: true });
  const isolatedConfigDir = appDataDir ? join(getPrivateBackendDir(configDir), 'config') : '';
  if (isolatedConfigDir) {
    mkdirSync(isolatedConfigDir, { recursive: true });
  }
  const existingNoProxy = [process.env.NO_PROXY, process.env.no_proxy]
    .filter(Boolean)
    .join(',');
  const parts = existingNoProxy
    ? existingNoProxy.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    if (!parts.some((p) => p.toLowerCase() === host)) parts.push(host);
  }
  const mergedNoProxy = parts.join(',');
  return {
    ...process.env,
    AGY_WEB_STATE_DIR: stateDir,
    AGY_WEB_INSTANCE_ID: instanceId,
    NO_PROXY: mergedNoProxy,
    no_proxy: mergedNoProxy,
    ...(appDataDir ? { AGY_APP_DATA_DIR: appDataDir, AGY_WEB_CONFIG_DIR: isolatedConfigDir } : {}),
    ...(authToken ? { AGY_WEB_AUTH_TOKEN: authToken } : {}),
  };
}

function spawnOwnedProcess(
  launcher: ResolvedLauncher,
  args: string[],
  logFile: string,
  env: NodeJS.ProcessEnv,
): { child: ReturnType<typeof spawn>; spawnError: () => Error | null } {
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, 'a');
  let errRef: Error | null = null;
  try {
    const child = spawn(launcher.command, [...launcher.prefixArgs, ...args], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env,
    });
    child.on('error', (err) => {
      errRef = err;
    });
    child.unref();
    return { child, spawnError: () => errRef };
  } finally {
    closeSync(fd);
  }
}

async function waitForOwnedEndpoint(
  url: string,
  path: '/healthz' | '/api/health',
  expectedInstanceId: string,
  child: ReturnType<typeof spawn>,
  spawnError: () => Error | null,
  timeoutMs = 15_000,
): Promise<HealthProbeResult | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError() || child.exitCode !== null || child.signalCode !== null) {
      return null;
    }
    const probe = await probeServerHealth(url, { path, timeoutMs: 1200 });
    const matched =
      path === '/healthz'
        ? isOwnedDaemonHealthy(probe, expectedInstanceId)
        : isOwnedWebHealthy(probe, expectedInstanceId);
    if (matched) {
      if (child.exitCode !== null || child.signalCode !== null) return null;
      return probe;
    }
    await sleep(200);
  }
  return null;
}

async function readTailSnippet(logFile: string, maxLines = 20): Promise<string> {
  try {
    const raw = await readFile(logFile, 'utf-8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
  } catch {
    return '';
  }
}

async function stopVerifiedProcess(
  pid: number,
  port: number,
  path: '/healthz' | '/api/health',
  instanceId: string,
  authToken?: string,
): Promise<void> {
  if (!isPidAlive(pid)) return;
  const baseUrl = `http://127.0.0.1:${port}`;
  const probe = await probeServerHealth(baseUrl, { path, timeoutMs: 1200 });
  const owned =
    path === '/healthz'
      ? isOwnedDaemonHealthy(probe, instanceId)
      : isOwnedWebHealthy(probe, instanceId);
  // Refuse to signal or shutdown any process whose live endpoint does not prove ownership.
  if (!owned) return;

  try {
    const headers: Record<string, string> = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    await fetch(`${baseUrl}/internal/shutdown`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Fall back to direct termination of our verified owned PID below.
  }

  for (let i = 0; i < 20; i++) {
    await sleep(100);
    if (!isPidAlive(pid)) return;
  }

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 20; i++) {
    await sleep(100);
    if (!isPidAlive(pid)) return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already exited
  }
}

function forceKillFreshChild(child: ReturnType<typeof spawn>): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // Ignore teardown race
  }
}

export async function probeOwnedLocalStatus(configDir: string): Promise<HealthProbeResult> {
  const rec = await readLocalBackendRecord(configDir);
  if (!rec) {
    return { reachable: false, authRequired: false, error: '未启动' };
  }
  if (!isPidAlive(rec.webPid)) {
    return { reachable: false, authRequired: false, error: '后台进程已退出' };
  }
  const webHealth = await probeServerHealth(`http://127.0.0.1:${rec.webPort}`, {
    path: '/api/health',
    timeoutMs: 1200,
  });
  if (!isOwnedWebHealthy(webHealth, rec.instanceId)) {
    return { reachable: false, authRequired: false, error: '本地后台状态异常' };
  }
  if (!isPidAlive(rec.daemonPid)) {
    return { reachable: false, authRequired: false, error: '本地代理进程已退出' };
  }
  return webHealth;
}

export async function ensureLocalBackendRunning(
  cfg: LocalServiceConfig,
  configDir: string,
  resolveOpts: ResolveLauncherOptions = {},
): Promise<EnsureLocalBackendResult> {
  const desiredAppDataDir = resolveEffectiveAppDataDir(cfg);
  const existing = await readLocalBackendRecord(configDir);
  if (existing && existing.appDataDir !== desiredAppDataDir) {
    // Isolation mode changed: stop our old owned backend before launching the new profile.
    await stopLocalBackend(configDir, true);
  } else if (existing) {
    const daemonAlive = isPidAlive(existing.daemonPid);
    const webAlive = isPidAlive(existing.webPid);
    const daemonHealth = daemonAlive
      ? await probeServerHealth(`http://127.0.0.1:${existing.daemonPort}`, {
          path: '/healthz',
          timeoutMs: 1200,
        })
      : null;
    const webHealth = webAlive
      ? await probeServerHealth(`http://127.0.0.1:${existing.webPort}`, {
          path: '/api/health',
          timeoutMs: 1200,
        })
      : null;
    const daemonOk = Boolean(daemonHealth && isOwnedDaemonHealthy(daemonHealth, existing.instanceId));
    const webOk = Boolean(webHealth && isOwnedWebHealthy(webHealth, existing.instanceId));

    if (daemonOk && webOk) {
      return {
        ok: true,
        record: existing,
        url: `http://127.0.0.1:${existing.webPort}`,
        reusedDaemon: true,
        reusedWeb: true,
      };
    }

    if (daemonOk && !webOk) {
      const launcher = resolveAgyWebLauncher({
        ...resolveOpts,
        explicitBinaryPath: cfg.binaryPath,
      });
      if (!launcher) {
        return {
          ok: false,
          error: cfg.binaryPath
            ? `未找到指定的 agy-web 可执行文件：${cfg.binaryPath}`
            : '未找到内置或本地 agy-web 可执行文件，请在高级设置中手动指定。',
        };
      }
      const logsDir = getLocalBackendLogsDir(configDir);
      const webLog = join(logsDir, 'web.log');
      const webPort = await findFreeLoopbackPort(new Set([existing.daemonPort]));
      const env = buildChildEnv(
        configDir,
        existing.instanceId,
        desiredAppDataDir,
        existing.authToken,
      );
      const { child: webChild, spawnError } = spawnOwnedProcess(
        launcher,
        buildServeWebArgs(webPort, existing.daemonPort, cfg),
        webLog,
        env,
      );
      if (!webChild.pid) {
        return { ok: false, error: spawnError()?.message ?? '无法启动本地 Web 进程' };
      }
      const ready = await waitForOwnedEndpoint(
        `http://127.0.0.1:${webPort}`,
        '/api/health',
        existing.instanceId,
        webChild,
        spawnError,
        15_000,
      );
      if (!ready) {
        forceKillFreshChild(webChild);
        const tail = await readTailSnippet(webLog);
        return {
          ok: false,
          error: tail || spawnError()?.message || '本地 Web 服务启动超时',
        };
      }
      const updated: LocalBackendRecord = {
        ...existing,
        webPid: webChild.pid,
        webPort,
        binaryPath: launcher.displayPath,
      };
      await writeLocalBackendRecord(configDir, updated);
      return {
        ok: true,
        record: updated,
        url: `http://127.0.0.1:${webPort}`,
        reusedDaemon: true,
        reusedWeb: false,
      };
    }

    if (webOk) {
      await stopVerifiedProcess(
        existing.webPid,
        existing.webPort,
        '/api/health',
        existing.instanceId,
        existing.authToken,
      );
    }
    await removeLocalBackendRecord(configDir);
  }

  const launcher = resolveAgyWebLauncher({
    ...resolveOpts,
    explicitBinaryPath: cfg.binaryPath,
  });
  if (!launcher) {
    return {
      ok: false,
      error: cfg.binaryPath
        ? `未找到指定的 agy-web 可执行文件：${cfg.binaryPath}`
        : '未找到内置或本地 agy-web 可执行文件，请在高级设置中手动指定。',
    };
  }

  const instanceId = randomUUID();
  const authToken = randomBytes(24).toString('hex');
  const daemonPort = await findFreeLoopbackPort();
  const webPort = await findFreeLoopbackPort(new Set([daemonPort]));
  const logsDir = getLocalBackendLogsDir(configDir);
  const daemonLog = join(logsDir, 'daemon.log');
  const webLog = join(logsDir, 'web.log');

  const daemonEnv = buildChildEnv(configDir, instanceId, desiredAppDataDir);
  const { child: daemonChild, spawnError: daemonSpawnErr } = spawnOwnedProcess(
    launcher,
    buildServeDaemonArgs(daemonPort, cfg),
    daemonLog,
    daemonEnv,
  );
  if (!daemonChild.pid) {
    return { ok: false, error: daemonSpawnErr()?.message ?? '无法启动本地 Daemon 进程' };
  }
  const daemonReady = await waitForOwnedEndpoint(
    `http://127.0.0.1:${daemonPort}`,
    '/healthz',
    instanceId,
    daemonChild,
    daemonSpawnErr,
    15_000,
  );
  if (!daemonReady) {
    forceKillFreshChild(daemonChild);
    const tail = await readTailSnippet(daemonLog);
    return {
      ok: false,
      error: tail || daemonSpawnErr()?.message || '本地 Daemon 启动失败',
    };
  }

  const webEnv = buildChildEnv(configDir, instanceId, desiredAppDataDir, authToken);
  const { child: webChild, spawnError: webSpawnErr } = spawnOwnedProcess(
    launcher,
    buildServeWebArgs(webPort, daemonPort, cfg),
    webLog,
    webEnv,
  );
  if (!webChild.pid) {
    forceKillFreshChild(daemonChild);
    return { ok: false, error: webSpawnErr()?.message ?? '无法启动本地 Web 进程' };
  }
  const webReady = await waitForOwnedEndpoint(
    `http://127.0.0.1:${webPort}`,
    '/api/health',
    instanceId,
    webChild,
    webSpawnErr,
    15_000,
  );
  if (!webReady) {
    forceKillFreshChild(webChild);
    forceKillFreshChild(daemonChild);
    const tail = await readTailSnippet(webLog);
    return {
      ok: false,
      error: tail || webSpawnErr()?.message || '本地 Web 服务启动失败',
    };
  }

  const record: LocalBackendRecord = {
    instanceId,
    daemonPid: daemonChild.pid,
    daemonPort,
    webPid: webChild.pid,
    webPort,
    authToken,
    appDataDir: desiredAppDataDir,
    startedAt: new Date().toISOString(),
    binaryPath: launcher.displayPath,
  };
  await writeLocalBackendRecord(configDir, record);
  return {
    ok: true,
    record,
    url: `http://127.0.0.1:${webPort}`,
    reusedDaemon: false,
    reusedWeb: false,
  };
}

export async function stopLocalBackend(
  configDir: string,
  stopDaemon = true,
): Promise<{ ok: boolean }> {
  const rec = await readLocalBackendRecord(configDir);
  if (!rec) return { ok: true };
  await stopVerifiedProcess(
    rec.webPid,
    rec.webPort,
    '/api/health',
    rec.instanceId,
    rec.authToken,
  );
  if (stopDaemon) {
    await stopVerifiedProcess(rec.daemonPid, rec.daemonPort, '/healthz', rec.instanceId);
    await removeLocalBackendRecord(configDir);
  }
  return { ok: true };
}

export async function readLocalLogTail(
  configDir: string,
  kind: 'web' | 'daemon',
  maxLines = 120,
): Promise<{ path: string; exists: boolean; content: string }> {
  const logPath = join(
    getLocalBackendLogsDir(configDir),
    kind === 'daemon' ? 'daemon.log' : 'web.log',
  );
  try {
    const raw = await readFile(logPath, 'utf-8');
    const lines = raw.split(/\r?\n/);
    const tail = lines.slice(Math.max(0, lines.length - maxLines - 1)).join('\n');
    return { path: logPath, exists: true, content: tail };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { path: logPath, exists: false, content: '' };
    }
    throw err;
  }
}
