import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';

export interface AgyWebConfig {
  host?: string;
  port?: number;
  daemonHost?: string;
  daemonPort?: number;
  agyBin?: string;
  cwd?: string;
  /** Outbound proxy URL passed to `agy acp` and `agy` subcommands (http/https/socks5). */
  proxy?: string;
  /** Additional comma-separated NO_PROXY entries (loopback hosts are always appended). */
  noProxy?: string;
  /** Optional auth token when binding to non-loopback interfaces. */
  authToken?: string;
  /** Optional relative profile directory name under `~/.gemini/` for `agy acp --app-data-dir`. */
  appDataDir?: string;
}

export const DEFAULT_AGY_APP_DATA_DIR = 'antigravity-cli';

/**
 * Validate an `agy acp --app-data-dir` profile name. Matches `agy`'s own
 * contract: must be a relative directory name under `~/.gemini/`.
 */
export function validateAgyAppDataDirName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_AGY_APP_DATA_DIR;
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    !/^[A-Za-z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error(
      `Invalid app-data-dir "${trimmed}": must be a relative directory name containing only letters, numbers, '.', '_', or '-'`,
    );
  }
  return trimmed;
}

export function getAgyAppDataDirName(explicit?: string): string {
  const raw = explicit?.trim() || process.env.AGY_APP_DATA_DIR?.trim();
  if (!raw) return DEFAULT_AGY_APP_DATA_DIR;
  return validateAgyAppDataDirName(raw);
}

export function getAgyAppDataDir(explicit?: string): string {
  return join(homedir(), '.gemini', getAgyAppDataDirName(explicit));
}

export function getAgyBrainDir(explicitAppDataDir?: string): string {
  return (
    process.env.AGY_BRAIN_DIR?.trim() || join(getAgyAppDataDir(explicitAppDataDir), 'brain')
  );
}

export function appendAgyAppDataDirArg(args: string[], appDataDir: string): string[] {
  const name = validateAgyAppDataDirName(appDataDir);
  if (name === DEFAULT_AGY_APP_DATA_DIR) return args;
  const alreadyPresent = args.some(
    (a) =>
      a === '--app-data-dir' ||
      a === '--app_data_dir' ||
      a.startsWith('--app-data-dir=') ||
      a.startsWith('--app_data_dir='),
  );
  return alreadyPresent ? args : [...args, '--app-data-dir', name];
}

const VALID_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:']);
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Single authoritative loopback host check shared across CLI, webServer, and
 * daemonServer. Never treats wildcard bind addresses (`0.0.0.0`, `::`) as loopback.
 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTNAMES.has(host.trim().toLowerCase());
}

export function isWildcardHost(host: string): boolean {
  const trimmed = host.trim();
  return !trimmed || trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '[::]';
}

export function formatHttpUrl(host: string, port: number): string {
  const trimmed = host.trim();
  const formatted =
    trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
  return `http://${formatted}:${port}`;
}

export function resolveAccessibleUrls(
  host: string,
  port: number,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): { localUrl: string | null; networkUrls: string[] } {
  const trimmed = host.trim();
  if (!isWildcardHost(trimmed)) {
    const url = formatHttpUrl(trimmed, port);
    return isLoopbackHost(trimmed)
      ? { localUrl: url, networkUrls: [] }
      : { localUrl: null, networkUrls: [url] };
  }

  const includeIpv6 = trimmed === '::' || trimmed === '[::]';
  const ipv4: string[] = [];
  const ipv6: string[] = [];
  const seen = new Set<string>();

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal || !info.address) continue;
      if (info.family === 'IPv4') {
        if (info.address === '0.0.0.0' || info.address.startsWith('169.254.')) continue;
        if (!seen.has(info.address)) {
          seen.add(info.address);
          ipv4.push(formatHttpUrl(info.address, port));
        }
      } else if (includeIpv6 && info.family === 'IPv6') {
        const addr = info.address.split('%')[0];
        if (!addr || addr === '::' || /^fe[89ab][0-9a-f]:/i.test(addr)) continue;
        const key = addr.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          ipv6.push(formatHttpUrl(addr, port));
        }
      }
    }
  }

  return {
    localUrl: formatHttpUrl('127.0.0.1', port),
    networkUrls: [...ipv4, ...ipv6],
  };
}

export function getAgyWebConfigDir(): string {
  const override = process.env.AGY_WEB_CONFIG_DIR?.trim();
  if (override) return override;
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'agy-web');
  }
  return join(homedir(), '.config', 'agy-web');
}

export function getLegacyConfigDir(): string {
  return join(homedir(), '.config', 'acp-workbench');
}

export function getAgyWebStateDir(): string {
  const override = process.env.AGY_WEB_STATE_DIR?.trim();
  if (override) return override;
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agy-web', 'state');
  }
  return join(homedir(), '.local', 'state', 'agy-web');
}

export function getAgyWebConfigPath(): string {
  return (
    process.env.AGY_WEB_CONFIG_FILE?.trim() ||
    join(getAgyWebConfigDir(), 'config.json')
  );
}

/**
 * Normalize a workspace directory path consistently across workspaces.json and
 * quick-chat.json (strip trailing slashes except root `/` or `C:/`, uppercase
 * Windows drive letters).
 */
export function normalizeWorkspacePath(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  if (trimmed === '/') return '/';
  if (/^[A-Za-z]:[/\\]*$/.test(trimmed)) {
    return `${trimmed.slice(0, 2).toUpperCase()}/`;
  }
  const withoutTrailing = trimmed.replace(/[/\\]+$/, '');
  if (!withoutTrailing) return '/';
  return /^[a-z]:/.test(withoutTrailing)
    ? `${withoutTrailing[0].toUpperCase()}${withoutTrailing.slice(1)}`
    : withoutTrailing;
}

/**
 * Resolve a persisted data file path (e.g. `workspaces.json`, `session-prefs.json`).
 * Honors explicit env overrides first, otherwise uses `~/.config/agy-web/<file>`
 * and seamlessly falls back to reading `~/.config/acp-workbench/<file>` when
 * the new path has not been written yet.
 */
export function resolveDataFilePath(
  filename: string,
  envVarNames: readonly string[],
): { writePath: string; readPath: string } {
  for (const name of envVarNames) {
    const val = process.env[name]?.trim();
    if (val) return { writePath: val, readPath: val };
  }
  const primary = join(getAgyWebConfigDir(), filename);
  if (existsSync(primary)) {
    return { writePath: primary, readPath: primary };
  }
  const legacy = join(getLegacyConfigDir(), filename);
  if (existsSync(legacy)) {
    return { writePath: primary, readPath: legacy };
  }
  return { writePath: primary, readPath: primary };
}

export function validateProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid proxy URL: ${trimmed}`);
  }
  if (!VALID_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported proxy scheme "${parsed.protocol}" (expected http://, https://, socks5://, or socks5h://)`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Proxy URL is missing a hostname: ${trimmed}`);
  }
  return trimmed;
}

function sanitizePort(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > 65535) {
    return undefined;
  }
  return val;
}

function sanitizeConfig(raw: unknown): AgyWebConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: AgyWebConfig = {};
  if (typeof obj.host === 'string' && obj.host.trim()) out.host = obj.host.trim();
  const port = sanitizePort(obj.port);
  if (port !== undefined) out.port = port;
  if (typeof obj.daemonHost === 'string' && obj.daemonHost.trim()) {
    out.daemonHost = obj.daemonHost.trim();
  }
  const daemonPort = sanitizePort(obj.daemonPort);
  if (daemonPort !== undefined) out.daemonPort = daemonPort;
  if (typeof obj.agyBin === 'string' && obj.agyBin.trim()) out.agyBin = obj.agyBin.trim();
  if (typeof obj.cwd === 'string' && obj.cwd.trim()) out.cwd = obj.cwd.trim();
  if (typeof obj.proxy === 'string' && obj.proxy.trim()) {
    try {
      out.proxy = validateProxyUrl(obj.proxy);
    } catch {
      // Ignore malformed proxy stored on disk rather than crashing startup
    }
  }
  if (typeof obj.noProxy === 'string' && obj.noProxy.trim()) out.noProxy = obj.noProxy.trim();
  if (typeof obj.authToken === 'string' && obj.authToken.trim()) {
    out.authToken = obj.authToken.trim();
  }
  if (typeof obj.appDataDir === 'string' && obj.appDataDir.trim()) {
    try {
      const validated = validateAgyAppDataDirName(obj.appDataDir);
      if (validated !== DEFAULT_AGY_APP_DATA_DIR) out.appDataDir = validated;
    } catch {
      // Ignore malformed appDataDir stored on disk rather than crashing startup
    }
  }
  return out;
}

async function readAgyWebConfigStrict(path: string): Promise<AgyWebConfig> {
  try {
    const raw = await readFile(path, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON object in ${path}`);
    }
    return sanitizeConfig(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {};
    }
    throw err;
  }
}

export async function loadAgyWebConfig(): Promise<AgyWebConfig> {
  const path = getAgyWebConfigPath();
  try {
    return await readAgyWebConfigStrict(path);
  } catch (err) {
    console.warn(`[agy-web] failed to read config ${path}:`, err);
    return {};
  }
}

export async function updateAgyWebConfig(
  patch: Partial<{ [K in keyof AgyWebConfig]: AgyWebConfig[K] | null }>,
): Promise<AgyWebConfig> {
  const path = getAgyWebConfigPath();
  if (typeof patch.proxy === 'string' && patch.proxy.trim()) {
    validateProxyUrl(patch.proxy);
  }
  return serializeFileWrite(path, async () => {
    const current = await readAgyWebConfigStrict(path);
    const next: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    const clean = sanitizeConfig(next);
    await writeJsonAtomic(path, clean, { mode: 0o600 });
    return clean;
  });
}

function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getAgyBinaryNames(): string[] {
  return process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
}

function getStandardAgyFallbacks(): string[] {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return [
      join(localAppData, 'agy', 'bin', 'agy.exe'),
      join(homedir(), '.local', 'bin', 'agy.exe'),
    ];
  }
  return [
    join(homedir(), '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ];
}

/**
 * Locate an actually-installed `agy` binary on disk, returning `null` if not
 * installed yet (used for zero-to-chat bootstrap checks).
 *
 * When an explicit binary path/name is configured (via argument or env var),
 * only that explicit override is checked — never silently fall back to a
 * different installation on disk.
 */
export function findInstalledAgyBinary(explicit?: string): string | null {
  const override =
    explicit?.trim() ||
    process.env.AGY_WEB_AGY_BIN?.trim() ||
    process.env.ACP_AGENT?.trim() ||
    '';

  if (override) {
    if (override.includes('/') || override.includes('\\')) {
      return isExecutableFile(override) ? override : null;
    }
    const pathEnv = process.env.PATH ?? '';
    const names =
      process.platform === 'win32' && !/\.[a-z0-9]+$/i.test(override)
        ? [`${override}.exe`, `${override}.cmd`, override]
        : [override];
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      for (const name of names) {
        const full = join(dir, name);
        if (isExecutableFile(full)) return full;
      }
    }
    return null;
  }

  const pathEnv = process.env.PATH ?? '';
  const binNames = getAgyBinaryNames();
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of binNames) {
      const full = join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }

  for (const fb of getStandardAgyFallbacks()) {
    if (isExecutableFile(fb)) return fb;
  }

  return null;
}

/** Auto-detect the `agy` binary path: explicit > env > PATH > standard local locations. */
export function resolveAgyBinary(explicit?: string): string {
  const found = findInstalledAgyBinary(explicit);
  if (found) return found;
  const fallbackName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  return (
    explicit?.trim() ||
    process.env.AGY_WEB_AGY_BIN?.trim() ||
    process.env.ACP_AGENT?.trim() ||
    fallbackName
  );
}

export function mergeNoProxyList(...lists: Array<string | undefined>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [...lists, LOOPBACK_NO_PROXY.join(',')]) {
    if (!list) continue;
    for (const part of list.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out.join(',');
}

/** Ensure loopback (and optional extra probe target) traffic in the current process never routes through a proxy. */
export function ensureLoopbackNoProxyInProcess(...extraHosts: string[]): void {
  const merged = mergeNoProxyList(
    process.env.NO_PROXY,
    process.env.no_proxy,
    extraHosts.filter(Boolean).join(','),
  );
  process.env.NO_PROXY = merged;
  process.env.no_proxy = merged;
}

/**
 * Build environment variables for `agy acp` and `agy` CLI subcommands, applying
 * configured proxy settings while always preserving loopback `NO_PROXY`.
 */
export function buildAgySubprocessEnv(options?: {
  proxy?: string;
  noProxy?: string;
  baseEnv?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const base = options?.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined) env[k] = v;
  }

  const proxy =
    options?.proxy?.trim() ||
    env.AGY_WEB_PROXY?.trim() ||
    env.HTTPS_PROXY?.trim() ||
    env.https_proxy?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    env.ALL_PROXY?.trim() ||
    env.all_proxy?.trim() ||
    '';

  if (proxy) {
    env.HTTP_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
    env.ALL_PROXY = proxy;
    env.http_proxy = proxy;
    env.https_proxy = proxy;
    env.all_proxy = proxy;
  }

  const noProxy = mergeNoProxyList(
    env.NO_PROXY,
    env.no_proxy,
    env.AGY_WEB_NO_PROXY,
    options?.noProxy,
  );
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  return env;
}

/** Resolve effective proxy (explicit > AGY_WEB_PROXY > config > standard proxy env). */
export function getEffectiveProxySummary(config: AgyWebConfig, explicitProxy?: string): {
  configuredProxy: string;
  effectiveProxy: string;
  source: 'cli' | 'env' | 'config' | 'none';
  noProxy: string;
} {
  const configuredProxy = config.proxy?.trim() ?? '';
  let effectiveProxy = '';
  let source: 'cli' | 'env' | 'config' | 'none' = 'none';
  if (explicitProxy?.trim()) {
    effectiveProxy = explicitProxy.trim();
    source = 'cli';
  } else if (process.env.AGY_WEB_PROXY?.trim()) {
    effectiveProxy = process.env.AGY_WEB_PROXY.trim();
    source = 'env';
  } else if (configuredProxy) {
    effectiveProxy = configuredProxy;
    source = 'config';
  } else {
    const envProxy =
      process.env.HTTPS_PROXY?.trim() ||
      process.env.https_proxy?.trim() ||
      process.env.HTTP_PROXY?.trim() ||
      process.env.http_proxy?.trim() ||
      process.env.ALL_PROXY?.trim() ||
      process.env.all_proxy?.trim() ||
      '';
    if (envProxy) {
      effectiveProxy = envProxy;
      source = 'env';
    }
  }
  const noProxy = mergeNoProxyList(
    process.env.NO_PROXY,
    process.env.no_proxy,
    process.env.AGY_WEB_NO_PROXY,
    config.noProxy,
  );
  return { configuredProxy, effectiveProxy, source, noProxy };
}
