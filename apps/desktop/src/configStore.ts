import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface LocalServiceConfig {
  cwd?: string;
  binaryPath?: string;
  autoStart: boolean;
  isolateSessions: boolean;
}

export interface RemoteProfile {
  id: string;
  name: string;
  url: string;
  authToken?: string;
}

export type ActiveTarget =
  | { kind: 'local' }
  | { kind: 'remote'; profileId: string }
  | null;

export interface DesktopConfig {
  activeTarget: ActiveTarget;
  localService: LocalServiceConfig | null;
  remoteProfiles: RemoteProfile[];
  closeToTray: boolean;
}

export function getDefaultDesktopConfigPath(): string {
  const override = process.env.AGY_WEB_DESKTOP_CONFIG_FILE?.trim();
  if (override) return override;
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'agy-web', 'desktop-config.json');
  }
  return join(homedir(), '.config', 'agy-web', 'desktop-config.json');
}

export function createEmptyConfig(): DesktopConfig {
  return {
    activeTarget: null,
    localService: null,
    remoteProfiles: [],
    closeToTray: true,
  };
}

export function createDefaultLocalServiceConfig(
  patch?: Partial<LocalServiceConfig>,
): LocalServiceConfig {
  return {
    ...(patch?.cwd?.trim() ? { cwd: patch.cwd.trim() } : {}),
    ...(patch?.binaryPath?.trim() ? { binaryPath: patch.binaryPath.trim() } : {}),
    autoStart: patch?.autoStart !== false,
    isolateSessions: patch?.isolateSessions !== false,
  };
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Server URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid server URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}" (expected http:// or https://)`);
  }
  if (!parsed.hostname) {
    throw new Error(`Server URL is missing a hostname: ${trimmed}`);
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

function sanitizeLocalService(raw: unknown): LocalServiceConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: LocalServiceConfig = {
    autoStart: typeof obj.autoStart === 'boolean' ? obj.autoStart : true,
    isolateSessions: typeof obj.isolateSessions === 'boolean' ? obj.isolateSessions : true,
  };
  if (typeof obj.cwd === 'string' && obj.cwd.trim()) out.cwd = obj.cwd.trim();
  if (typeof obj.binaryPath === 'string' && obj.binaryPath.trim()) {
    out.binaryPath = obj.binaryPath.trim();
  }
  return out;
}

function sanitizeRemoteProfile(raw: unknown): RemoteProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : '';
  if (!id || !rawUrl) return null;
  let url: string;
  try {
    url = normalizeServerUrl(rawUrl);
  } catch {
    return null;
  }
  const out: RemoteProfile = {
    id,
    name: name || url,
    url,
  };
  if (typeof obj.authToken === 'string' && obj.authToken.trim()) {
    out.authToken = obj.authToken.trim();
  }
  return out;
}

export function sanitizeDesktopConfig(raw: unknown): DesktopConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createEmptyConfig();
  }
  const obj = raw as Record<string, unknown>;
  const localService = sanitizeLocalService(obj.localService);
  const remoteProfiles: RemoteProfile[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(obj.remoteProfiles)) {
    for (const item of obj.remoteProfiles) {
      const profile = sanitizeRemoteProfile(item);
      if (!profile || seenIds.has(profile.id)) continue;
      seenIds.add(profile.id);
      remoteProfiles.push(profile);
    }
  }

  let activeTarget: ActiveTarget = null;
  const rawTarget = obj.activeTarget as Record<string, unknown> | null | undefined;
  if (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget)) {
    if (rawTarget.kind === 'local' && localService) {
      activeTarget = { kind: 'local' };
    } else if (
      rawTarget.kind === 'remote' &&
      typeof rawTarget.profileId === 'string' &&
      seenIds.has(rawTarget.profileId)
    ) {
      activeTarget = { kind: 'remote', profileId: rawTarget.profileId };
    }
  }

  return {
    activeTarget,
    localService,
    remoteProfiles,
    closeToTray: typeof obj.closeToTray === 'boolean' ? obj.closeToTray : true,
  };
}

async function readStrict(configPath: string): Promise<DesktopConfig> {
  try {
    const raw = await readFile(configPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON object in ${configPath}`);
    }
    return sanitizeDesktopConfig(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return createEmptyConfig();
    }
    throw err;
  }
}

export async function loadDesktopConfig(
  configPath: string = getDefaultDesktopConfigPath(),
): Promise<DesktopConfig> {
  try {
    return await readStrict(configPath);
  } catch (err) {
    console.warn(`[agy-desktop] failed to read config ${configPath}:`, err);
    return createEmptyConfig();
  }
}

export async function saveDesktopConfig(
  next: DesktopConfig,
  configPath: string = getDefaultDesktopConfigPath(),
): Promise<DesktopConfig> {
  const clean = sanitizeDesktopConfig(next);
  await mkdir(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(clean, null, 2) + '\n', {
    encoding: 'utf-8',
    mode: 0o600,
  });
  await rename(tmpPath, configPath);
  if (process.platform !== 'win32') {
    await chmod(configPath, 0o600).catch(() => {});
  }
  return clean;
}

const writeQueues = new Map<string, Promise<unknown>>();

export async function updateDesktopConfig(
  updater: (current: DesktopConfig) => DesktopConfig,
  configPath: string = getDefaultDesktopConfigPath(),
): Promise<DesktopConfig> {
  const prev = writeQueues.get(configPath) ?? Promise.resolve();
  const task = prev
    .catch(() => undefined)
    .then(async () => {
      const current = await readStrict(configPath);
      const updated = updater(current);
      return saveDesktopConfig(updated, configPath);
    });
  writeQueues.set(configPath, task);
  try {
    return await task;
  } finally {
    if (writeQueues.get(configPath) === task) {
      writeQueues.delete(configPath);
    }
  }
}
