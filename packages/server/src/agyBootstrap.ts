import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  buildAgySubprocessEnv,
  DEFAULT_AGY_APP_DATA_DIR,
  findInstalledAgyBinary,
  getAgyAppDataDirName,
  getEffectiveProxySummary,
  loadAgyWebConfig,
} from './agyWebConfig.js';

const execFileAsync = promisify(execFile);

const AGY_RELEASE_BASE_URL =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';

export interface AgyManifest {
  version: string;
  url: string;
  sha512: string;
}

export interface AgyInstallProgress {
  state: 'idle' | 'fetching_manifest' | 'downloading' | 'verifying' | 'installed' | 'error';
  platformKey?: string;
  version?: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  installedPath?: string;
  message?: string;
  error?: string;
}

export interface AgyAuthStatus {
  installed: boolean;
  agyBin: string;
  version?: string;
  authenticated: boolean;
  account?: string;
  method?: string;
  raw?: string;
  error?: string;
}

export interface AgyBootstrapStatus extends AgyAuthStatus {
  platformKey: string | null;
  defaultInstallPath: string;
  install: AgyInstallProgress;
  pendingLogin: { loginId: string; authUrl: string; createdAt: string } | null;
}

export function getAgyPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const normArch =
    arch === 'x64' || arch === 'amd64'
      ? 'amd64'
      : arch === 'arm64' || arch === 'aarch64'
        ? 'arm64'
        : null;
  if (!normArch) return null;
  if (platform === 'linux') return `linux_${normArch}`;
  if (platform === 'darwin') return `darwin_${normArch}`;
  if (platform === 'win32') return `windows_${normArch}`;
  return null;
}

export function getDefaultAgyInstallPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agy', 'bin', 'agy.exe');
  }
  return join(homedir(), '.local', 'bin', 'agy');
}

export function parseAgyLoginStatusOutput(
  stdout: string,
  stderr = '',
): { authenticated: boolean; account?: string; method?: string; raw: string } {
  const raw = `${stdout}\n${stderr}`.trim();
  // Example: "Signed in as user@example.com (Google OAuth)."
  const signedInMatch = raw.match(/Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i);
  if (signedInMatch) {
    return {
      authenticated: true,
      account: signedInMatch[1].trim(),
      ...(signedInMatch[2]?.trim() ? { method: signedInMatch[2].trim() } : {}),
      raw,
    };
  }
  if (/not signed in|not logged in|run ['"]agy login['"]/i.test(raw)) {
    return { authenticated: false, raw };
  }
  return { authenticated: false, raw };
}

export function extractOAuthUrlFromOutput(text: string): string | null {
  const match = text.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth\S+/i);
  if (match) return match[0].replace(/[.,;)]+$/, '');
  const generic = text.match(/https:\/\/[^\s"'<>]+/i);
  return generic ? generic[0].replace(/[.,;)]+$/, '') : null;
}

async function resolveEffectiveProxy(explicitProxy?: string, explicitNoProxy?: string) {
  const cfg = await loadAgyWebConfig();
  const summary = getEffectiveProxySummary(cfg, explicitProxy);
  return {
    proxy: summary.effectiveProxy || undefined,
    noProxy: explicitNoProxy ?? summary.noProxy,
  };
}

const versionCache = new Map<string, string>();

async function readAgyVersion(agyBin: string, env: Record<string, string>): Promise<string | undefined> {
  const cached = versionCache.get(agyBin);
  if (cached) return cached;
  try {
    const { stdout } = await execFileAsync(agyBin, ['--version'], {
      timeout: 8000,
      env,
      windowsHide: true,
    });
    const v = stdout.trim().split(/\r?\n/)[0]?.trim();
    if (v) {
      versionCache.set(agyBin, v);
      return v;
    }
  } catch {
    // Non-fatal
  }
  return undefined;
}

async function runAgyAcpRequest(
  agyBin: string,
  appDataDir: string,
  method: string,
  params: Record<string, unknown>,
  env: Record<string, string>,
  timeoutMs = 12_000,
): Promise<{ result?: unknown; error?: { code?: number; message?: string } }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(agyBin, ['acp', '--app-data-dir', appDataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    });
    let buffer = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        proc.kill('SIGTERM');
      } catch {
        // Ignore already exited
      }
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Timed out waiting for agy acp ${method}`)));
    }, timeoutMs);

    proc.on('error', (err) => finish(() => reject(err)));
    proc.on('close', (code) =>
      finish(() => reject(new Error(`agy acp ${method} exited early with code ${code}`))),
    );
    proc.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          proc.stdin?.write(
            JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }) + '\n',
          );
        } else if (msg.id === 2) {
          finish(() => resolve({ result: msg.result, error: msg.error }));
        }
      }
    });
    proc.stdin?.on('error', () => {});
    proc.stdin?.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'agy-web', version: '0.1.0' },
        },
      }) + '\n',
    );
  });
}

export async function getAgyAuthStatus(options?: {
  agyBin?: string;
  proxy?: string;
  noProxy?: string;
}): Promise<AgyAuthStatus> {
  const installedPath = findInstalledAgyBinary(options?.agyBin);
  if (!installedPath) {
    return {
      installed: false,
      agyBin: options?.agyBin?.trim() || getDefaultAgyInstallPath(),
      authenticated: false,
    };
  }

  const { proxy, noProxy } = await resolveEffectiveProxy(options?.proxy, options?.noProxy);
  const env = buildAgySubprocessEnv({ proxy, noProxy });
  const version = await readAgyVersion(installedPath, env);
  const appDataDir = getAgyAppDataDirName();

  if (appDataDir !== DEFAULT_AGY_APP_DATA_DIR) {
    try {
      const resp = await runAgyAcpRequest(installedPath, appDataDir, 'session/list', {}, env);
      const authenticated = !resp.error;
      return {
        installed: true,
        agyBin: installedPath,
        ...(version ? { version } : {}),
        authenticated,
        ...(authenticated
          ? { method: 'Google OAuth' }
          : { raw: resp.error?.message || 'Authentication required' }),
      };
    } catch (err) {
      return {
        installed: true,
        agyBin: installedPath,
        ...(version ? { version } : {}),
        authenticated: false,
        raw: err instanceof Error ? err.message : String(err),
      };
    }
  }

  try {
    const { stdout, stderr } = await execFileAsync(installedPath, ['login', '--status'], {
      timeout: 12_000,
      env,
      windowsHide: true,
    });
    const parsed = parseAgyLoginStatusOutput(stdout, stderr);
    return {
      installed: true,
      agyBin: installedPath,
      ...(version ? { version } : {}),
      authenticated: parsed.authenticated,
      ...(parsed.account ? { account: parsed.account } : {}),
      ...(parsed.method ? { method: parsed.method } : {}),
      raw: parsed.raw,
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; code?: number | string };
    const parsed = parseAgyLoginStatusOutput(e.stdout ?? '', e.stderr ?? '');
    return {
      installed: true,
      agyBin: installedPath,
      ...(version ? { version } : {}),
      authenticated: false,
      raw: parsed.raw || e.message || '',
    };
  }
}

// ── Official binary download & SHA-512 verification ─────────────────────────

let currentInstallProgress: AgyInstallProgress = {
  state: 'idle',
  downloadedBytes: 0,
  totalBytes: 0,
  percent: 0,
};
let activeInstallPromise: Promise<AgyInstallProgress> | null = null;
const installListeners = new Set<(progress: AgyInstallProgress) => void>();

function emitInstallProgress(next: AgyInstallProgress): void {
  currentInstallProgress = { ...next };
  for (const listener of installListeners) {
    try {
      listener(currentInstallProgress);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function getAgyInstallProgress(): AgyInstallProgress {
  return { ...currentInstallProgress };
}

export function subscribeAgyInstallProgress(
  listener: (progress: AgyInstallProgress) => void,
): () => void {
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
  };
}

function isSocksProxy(proxy?: string): boolean {
  return Boolean(proxy && /^socks/i.test(proxy.trim()));
}

async function fetchJsonWithProxy<T>(url: string, proxy?: string): Promise<T> {
  if (isSocksProxy(proxy)) {
    const { stdout } = await execFileAsync(
      'curl',
      ['-fsSL', '--max-time', '20', '--proxy', proxy!, url],
      { maxBuffer: 2 * 1024 * 1024, windowsHide: true },
    );
    return JSON.parse(stdout) as T;
  }
  const init: RequestInit & { proxy?: string } = {
    signal: AbortSignal.timeout(20_000),
    ...(proxy ? { proxy } : {}),
  };
  const resp = await fetch(url, init);
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return (await resp.json()) as T;
}

async function downloadFileWithSha512(
  url: string,
  destPath: string,
  proxy: string | undefined,
  onProgress: (downloadedBytes: number, totalBytes: number) => void,
): Promise<string> {
  const hash = createHash('sha512');

  if (isSocksProxy(proxy)) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('curl', ['-fsSL', '--proxy', proxy!, url], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const out = createWriteStream(destPath);
      let downloaded = 0;
      let errText = '';
      let settled = false;
      let childClosed = false;
      let childExitCode: number | null = null;
      let outFinished = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        out.destroy();
        if (!childClosed && child.exitCode === null && !child.killed) {
          try {
            child.kill();
          } catch {}
        }
        reject(err);
      };

      const maybeResolve = () => {
        if (settled || !childClosed || !outFinished) return;
        settled = true;
        if (childExitCode === 0) {
          resolve();
        } else {
          reject(new Error(errText.trim() || `curl exited with code ${childExitCode}`));
        }
      };

      out.on('error', (err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
      out.on('finish', () => {
        outFinished = true;
        maybeResolve();
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        downloaded += chunk.length;
        hash.update(chunk);
        onProgress(downloaded, 0);
      });
      child.stdout?.pipe(out);
      child.stderr?.on('data', (chunk: Buffer) => {
        errText += chunk.toString('utf-8');
      });
      child.on('error', (err) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
      child.on('close', (code) => {
        childClosed = true;
        childExitCode = code;
        if (code !== 0) {
          fail(new Error(errText.trim() || `curl exited with code ${code}`));
          return;
        }
        if (!child.stdout) {
          out.end();
        }
        maybeResolve();
      });
    });
    return hash.digest('hex');
  }

  const init: RequestInit & { proxy?: string } = {
    ...(proxy ? { proxy } : {}),
  };
  const resp = await fetch(url, init);
  if (!resp.ok || !resp.body) {
    throw new Error(`Download failed (HTTP ${resp.status})`);
  }

  const totalBytes = Number.parseInt(resp.headers.get('content-length') ?? '0', 10) || 0;
  const out = createWriteStream(destPath);
  let writeErr: Error | null = null;
  out.on('error', (err) => {
    writeErr = err;
  });
  const reader = resp.body.getReader();
  let downloaded = 0;
  let lastEmit = 0;

  try {
    while (true) {
      if (writeErr) throw writeErr;
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (writeErr) throw writeErr;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      hash.update(buf);
      if (!out.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          if (writeErr) {
            reject(writeErr);
            return;
          }
          const onDrain = () => {
            out.off('error', onErr);
            resolve();
          };
          const onErr = (err: Error) => {
            out.off('drain', onDrain);
            reject(err);
          };
          out.once('drain', onDrain);
          out.once('error', onErr);
        });
      }
      downloaded += buf.byteLength;
      const now = Date.now();
      if (now - lastEmit >= 120 || (totalBytes > 0 && downloaded >= totalBytes)) {
        lastEmit = now;
        onProgress(downloaded, totalBytes);
      }
    }
    if (writeErr) throw writeErr;
    await new Promise<void>((resolve, reject) => {
      out.once('error', reject);
      out.end(() => {
        out.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    out.destroy();
    throw err;
  }

  return hash.digest('hex');
}

export async function installAgyBinary(options?: {
  targetPath?: string;
  proxy?: string;
  noProxy?: string;
  force?: boolean;
}): Promise<AgyInstallProgress> {
  if (activeInstallPromise) return activeInstallPromise;

  const task = (async (): Promise<AgyInstallProgress> => {
    const platformKey = getAgyPlatformKey();
    if (!platformKey) {
      const err = `Unsupported OS/architecture: ${process.platform}/${process.arch}`;
      emitInstallProgress({
        state: 'error',
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        error: err,
      });
      throw new Error(err);
    }

    const targetPath = options?.targetPath?.trim() || getDefaultAgyInstallPath();
    if (!options?.force && existsSync(targetPath)) {
      const done: AgyInstallProgress = {
        state: 'installed',
        platformKey,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 100,
        installedPath: targetPath,
        message: 'agy is already installed',
      };
      emitInstallProgress(done);
      return done;
    }

    let tmpPath: string | null = null;
    let manifestVersion: string | undefined;

    try {
      const { proxy } = await resolveEffectiveProxy(options?.proxy, options?.noProxy);

      emitInstallProgress({
        state: 'fetching_manifest',
        platformKey,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        message: `Fetching release manifest for ${platformKey}...`,
      });

      const manifestUrl = `${AGY_RELEASE_BASE_URL}/manifests/${platformKey}.json`;
      const manifest = await fetchJsonWithProxy<AgyManifest>(manifestUrl, proxy);
      if (!manifest?.url || !manifest?.sha512) {
        throw new Error(`Invalid release manifest from ${manifestUrl}`);
      }
      manifestVersion = manifest.version;

      const destDir = dirname(targetPath);
      await mkdir(destDir, { recursive: true });
      tmpPath = `${targetPath}.download.${process.pid}.${Date.now()}`;

      emitInstallProgress({
        state: 'downloading',
        platformKey,
        version: manifest.version,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        message: `Downloading agy ${manifest.version}...`,
      });

      const actualSha512 = await downloadFileWithSha512(
        manifest.url,
        tmpPath,
        proxy,
        (downloadedBytes, totalBytes) => {
          const percent =
            totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
          emitInstallProgress({
            state: 'downloading',
            platformKey,
            version: manifest.version,
            downloadedBytes,
            totalBytes,
            percent,
            message: `Downloading agy ${manifest.version}...`,
          });
        },
      );

      emitInstallProgress({
        state: 'verifying',
        platformKey,
        version: manifest.version,
        downloadedBytes: currentInstallProgress.downloadedBytes,
        totalBytes: currentInstallProgress.totalBytes,
        percent: 99,
        message: 'Verifying SHA-512 checksum...',
      });

      if (actualSha512.toLowerCase() !== manifest.sha512.trim().toLowerCase()) {
        throw new Error('SHA-512 checksum mismatch for downloaded agy binary');
      }

      if (process.platform !== 'win32') {
        await chmod(tmpPath, 0o755);
      }

      // On Windows, replacing an existing executable requires removing the old file first.
      if (process.platform === 'win32' && existsSync(targetPath)) {
        await unlink(targetPath).catch(() => {});
      }
      await rename(tmpPath, targetPath);
      versionCache.delete(targetPath);

      const done: AgyInstallProgress = {
        state: 'installed',
        platformKey,
        version: manifest.version,
        downloadedBytes: currentInstallProgress.downloadedBytes,
        totalBytes: currentInstallProgress.totalBytes,
        percent: 100,
        installedPath: targetPath,
        message: `Installed agy ${manifest.version} to ${targetPath}`,
      };
      emitInstallProgress(done);
      return done;
    } catch (err) {
      if (tmpPath) {
        await unlink(tmpPath).catch(() => {});
      }
      const message = err instanceof Error ? err.message : String(err);
      emitInstallProgress({
        state: 'error',
        platformKey,
        ...(manifestVersion ? { version: manifestVersion } : {}),
        downloadedBytes: currentInstallProgress.downloadedBytes,
        totalBytes: currentInstallProgress.totalBytes,
        percent: currentInstallProgress.percent,
        error: message,
      });
      throw err;
    }
  })().finally(() => {
    activeInstallPromise = null;
  });

  activeInstallPromise = task;
  return task;
}

// ── Headless Web OAuth login (`agy login --no-browser`) ─────────────────────

interface PendingOAuthSession {
  loginId: string;
  agyBin: string;
  authUrl: string;
  createdAt: string;
  proc: ChildProcess;
  output: string;
  exited: boolean;
  exitCode: number | null;
  timer: ReturnType<typeof setTimeout>;
  exitPromise: Promise<{ code: number | null; output: string }>;
}

let pendingOAuth: PendingOAuthSession | null = null;

export function cancelAgyOAuthLogin(): void {
  if (!pendingOAuth) return;
  const cur = pendingOAuth;
  pendingOAuth = null;
  clearTimeout(cur.timer);
  if (!cur.exited && !cur.proc.killed && cur.proc.exitCode === null) {
    try {
      cur.proc.stdin?.end();
      cur.proc.kill();
    } catch {
      // Ignore already exited
    }
  }
}

export function getPendingOAuthInfo(): { loginId: string; authUrl: string; createdAt: string } | null {
  if (!pendingOAuth || pendingOAuth.exited) return null;
  return {
    loginId: pendingOAuth.loginId,
    authUrl: pendingOAuth.authUrl,
    createdAt: pendingOAuth.createdAt,
  };
}

export async function startAgyOAuthLogin(options?: {
  agyBin?: string;
  proxy?: string;
  noProxy?: string;
}): Promise<{ loginId: string; authUrl: string }> {
  const installedPath = findInstalledAgyBinary(options?.agyBin);
  if (!installedPath) {
    throw new Error('agy binary is not installed yet');
  }

  cancelAgyOAuthLogin();

  const { proxy, noProxy } = await resolveEffectiveProxy(options?.proxy, options?.noProxy);
  const env = buildAgySubprocessEnv({ proxy, noProxy });
  const appDataDir = getAgyAppDataDirName();
  const loginArgs =
    appDataDir !== DEFAULT_AGY_APP_DATA_DIR
      ? ['acp', '--app-data-dir', appDataDir, '--login']
      : ['login', '--no-browser'];
  const proc = spawn(installedPath, loginArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  });
  proc.stdin?.on('error', () => {
    // Ignore EPIPE when login process exits early
  });

  const loginId = randomUUID();
  let output = '';
  let resolveExit!: (res: { code: number | null; output: string }) => void;
  const exitPromise = new Promise<{ code: number | null; output: string }>((resolve) => {
    resolveExit = resolve;
  });

  const authUrl = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const urlTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.kill();
      } catch {}
      reject(new Error(`Timed out waiting for Google OAuth URL from agy login (${output.trim() || 'no output'})`));
    }, 15_000);

    const onChunk = (chunk: Buffer) => {
      output += chunk.toString('utf-8');
      if (!settled) {
        const found = extractOAuthUrlFromOutput(output);
        if (found) {
          settled = true;
          clearTimeout(urlTimer);
          resolve(found);
        }
      }
    };

    proc.stdout?.on('data', onChunk);
    proc.stderr?.on('data', onChunk);
    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(urlTimer);
        reject(err);
      }
      resolveExit({ code: -1, output: `${output}\n${err.message}` });
    });
    proc.on('close', (code) => {
      if (pendingOAuth?.loginId === loginId) {
        pendingOAuth.exited = true;
        pendingOAuth.exitCode = code;
      }
      resolveExit({ code, output });
      if (!settled) {
        settled = true;
        clearTimeout(urlTimer);
        reject(new Error(output.trim() || `agy login exited early with code ${code}`));
      }
    });
  });

  const timer = setTimeout(() => {
    if (pendingOAuth?.loginId === loginId) {
      cancelAgyOAuthLogin();
    }
  }, 10 * 60_000);
  timer.unref?.();

  pendingOAuth = {
    loginId,
    agyBin: installedPath,
    authUrl,
    createdAt: new Date().toISOString(),
    proc,
    output,
    exited: false,
    exitCode: null,
    timer,
    exitPromise,
  };

  return { loginId, authUrl };
}

export async function submitAgyOAuthCode(
  loginId: string,
  codeOrUrl: string,
  options?: { proxy?: string; noProxy?: string },
): Promise<{ ok: boolean; status?: AgyAuthStatus; error?: string }> {
  const trimmed = codeOrUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'Authorization code or callback URL is required' };
  }
  if (!pendingOAuth || (loginId && pendingOAuth.loginId !== loginId) || pendingOAuth.exited) {
    return { ok: false, error: 'Login session expired. Please start sign-in again.' };
  }

  const session = pendingOAuth;
  try {
    session.proc.stdin?.write(`${trimmed}\n`);
    session.proc.stdin?.end();
  } catch (err) {
    cancelAgyOAuthLogin();
    return { ok: false, error: err instanceof Error ? err.message : 'Failed to send authorization code' };
  }

  const result = await Promise.race([
    session.exitPromise,
    new Promise<{ code: number | null; output: string }>((_, reject) =>
      setTimeout(() => reject(new Error('Timed out completing OAuth exchange (check proxy settings)')), 45_000),
    ),
  ]).catch((err) => {
    cancelAgyOAuthLogin();
    return { code: -1, output: err instanceof Error ? err.message : String(err) };
  });

  if (pendingOAuth?.loginId === session.loginId) {
    clearTimeout(session.timer);
    pendingOAuth = null;
  }

  if (result.code !== 0) {
    const cleanedErr = result.output
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.includes('Open this URL') && !l.includes('accounts.google.com') && !l.includes('Paste the authorization'))
      .join(' ')
      .trim();
    return { ok: false, error: cleanedErr || `Authentication failed (exit ${result.code})` };
  }

  const status = await getAgyAuthStatus({
    agyBin: session.agyBin,
    proxy: options?.proxy,
    noProxy: options?.noProxy,
  });
  return { ok: true, status };
}

export async function logoutAgy(options?: {
  agyBin?: string;
  proxy?: string;
  noProxy?: string;
}): Promise<{ ok: boolean; message?: string }> {
  cancelAgyOAuthLogin();
  const installedPath = findInstalledAgyBinary(options?.agyBin);
  if (!installedPath) {
    return { ok: true, message: 'agy binary not installed' };
  }
  const { proxy, noProxy } = await resolveEffectiveProxy(options?.proxy, options?.noProxy);
  const env = buildAgySubprocessEnv({ proxy, noProxy });
  const appDataDir = getAgyAppDataDirName();
  if (appDataDir !== DEFAULT_AGY_APP_DATA_DIR) {
    await runAgyAcpRequest(installedPath, appDataDir, 'logout', {}, env, 15_000);
    return { ok: true, message: 'Signed out' };
  }
  await execFileAsync(installedPath, ['logout'], {
    timeout: 15_000,
    env,
    windowsHide: true,
  });
  return { ok: true, message: 'Signed out' };
}

export async function getAgyBootstrapStatus(options?: {
  agyBin?: string;
  proxy?: string;
  noProxy?: string;
}): Promise<AgyBootstrapStatus> {
  const auth = await getAgyAuthStatus(options);
  return {
    ...auth,
    platformKey: getAgyPlatformKey(),
    defaultInstallPath: getDefaultAgyInstallPath(),
    install: getAgyInstallProgress(),
    pendingLogin: getPendingOAuthInfo(),
  };
}
