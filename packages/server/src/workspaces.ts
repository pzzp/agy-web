import { copyFile, readFile, rename } from 'node:fs/promises';
import { serializeFileWrite, writeJsonAtomic } from './atomicFile.js';
import { normalizeWorkspacePath, resolveDataFilePath } from './agyWebConfig.js';
import { getDispatcherWorkspaceDir, isManagedWorktreePath } from './dispatcher.js';
import { getQuickChatWorkspaceDir } from './quickChat.js';

function isInternalManagedCwd(cwd: string): boolean {
  return (
    cwd === getQuickChatWorkspaceDir() ||
    cwd === getDispatcherWorkspaceDir() ||
    isManagedWorktreePath(cwd)
  );
}

export { normalizeWorkspacePath };

interface PersistedWorkspaceState {
  workspaces: string[];
  dismissed: string[];
}

function getWorkspacesPaths(): { readPath: string; writePath: string } {
  return resolveDataFilePath('workspaces.json', ['AGY_WEB_WORKSPACES_FILE', 'ACP_WORKSPACES_FILE']);
}

function getWorkspacesFilePath(): string {
  return getWorkspacesPaths().writePath;
}

function dedupePaths(paths: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const norm = normalizeWorkspacePath(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

async function backupCorruptWorkspacesFile(filePath: string, parseErr: unknown): Promise<void> {
  const backupPath = `${filePath}.corrupt.${Date.now()}`;
  console.warn(
    `[acp-server] corrupt workspaces file at ${filePath}; backing up to ${backupPath}:`,
    parseErr,
  );
  await serializeFileWrite(filePath, async () => {
    try {
      await rename(filePath, backupPath);
    } catch (renameErr) {
      try {
        await copyFile(filePath, backupPath);
      } catch {
        throw parseErr instanceof Error ? parseErr : renameErr;
      }
    }
  });
}

async function readPersistedState(filePath = getWorkspacesPaths().readPath): Promise<PersistedWorkspaceState> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { workspaces: [], dismissed: [] };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Expected root JSON object in workspaces state');
    }
  } catch (err) {
    if (err instanceof SyntaxError) {
      await backupCorruptWorkspacesFile(filePath, err);
      return { workspaces: [], dismissed: [] };
    }
    throw err;
  }

  const obj = parsed as Partial<PersistedWorkspaceState>;
  return {
    workspaces: Array.isArray(obj.workspaces) ? dedupePaths(obj.workspaces) : [],
    dismissed: Array.isArray(obj.dismissed) ? dedupePaths(obj.dismissed) : [],
  };
}

async function writePersistedState(
  state: PersistedWorkspaceState,
  filePath = getWorkspacesFilePath(),
): Promise<void> {
  await writeJsonAtomic(filePath, state);
}

function computeEffectiveWorkspaces(
  state: PersistedWorkspaceState,
  discoveredCwds: string[],
  defaultCwd: string,
): string[] {
  const dismissedSet = new Set(state.dismissed);

  const merged: string[] = [];
  const seen = new Set<string>();

  for (const cwd of state.workspaces) {
    if (!seen.has(cwd) && !isInternalManagedCwd(cwd)) {
      seen.add(cwd);
      merged.push(cwd);
    }
  }

  for (const raw of discoveredCwds) {
    const cwd = normalizeWorkspacePath(raw);
    if (!cwd || isInternalManagedCwd(cwd) || seen.has(cwd) || dismissedSet.has(cwd)) continue;
    seen.add(cwd);
    merged.push(cwd);
  }

  if (merged.length === 0) {
    const fallback = normalizeWorkspacePath(defaultCwd);
    if (fallback && !isInternalManagedCwd(fallback) && !dismissedSet.has(fallback)) {
      merged.push(fallback);
    }
  }

  return merged;
}

export async function hasPersistedWorkspaces(): Promise<boolean> {
  const state = await readPersistedState();
  return state.workspaces.length > 0;
}

/**
 * Load the effective workspace list shared across all client machines:
 * persisted user workspaces + any workspace discovered from `agy acp` session
 * history that the user has not explicitly dismissed.
 */
export async function loadServerWorkspaces(
  discoveredCwds: string[],
  defaultCwd: string,
): Promise<string[]> {
  const state = await readPersistedState();
  return computeEffectiveWorkspaces(state, discoveredCwds, defaultCwd);
}

/**
 * Atomically add a single workspace path (removing it from `dismissed` if
 * previously dismissed) and return the merged effective workspace list.
 */
export async function addServerWorkspace(
  path: string,
  discoveredCwds: string[],
  defaultCwd: string,
): Promise<string[]> {
  const { readPath, writePath } = getWorkspacesPaths();
  return serializeFileWrite(writePath, async () => {
    const prev = await readPersistedState(readPath);
    const norm = normalizeWorkspacePath(path);
    if (!norm || isInternalManagedCwd(norm)) {
      return computeEffectiveWorkspaces(prev, discoveredCwds, defaultCwd);
    }
    const preserved: string[] = [...prev.workspaces];
    if (prev.workspaces.length === 0) {
      const normDefault = normalizeWorkspacePath(defaultCwd);
      if (normDefault && !prev.dismissed.includes(normDefault)) {
        const prevEffective = computeEffectiveWorkspaces(prev, discoveredCwds, defaultCwd);
        if (prevEffective.includes(normDefault)) {
          preserved.push(normDefault);
        }
      }
    }
    const nextState: PersistedWorkspaceState = {
      workspaces: dedupePaths([...preserved, norm]),
      dismissed: prev.dismissed.filter((cwd) => cwd !== norm),
    };
    await writePersistedState(nextState, writePath);
    return computeEffectiveWorkspaces(nextState, discoveredCwds, defaultCwd);
  });
}

/**
 * Atomically remove a single workspace path and record it in `dismissed` so
 * neither discovered workspaces nor `defaultCwd` resurrect on reload.
 */
export async function removeServerWorkspace(
  path: string,
  discoveredCwds: string[],
  defaultCwd: string,
): Promise<string[]> {
  const { readPath, writePath } = getWorkspacesPaths();
  return serializeFileWrite(writePath, async () => {
    const prev = await readPersistedState(readPath);
    const norm = normalizeWorkspacePath(path);
    if (!norm || isInternalManagedCwd(norm)) {
      return computeEffectiveWorkspaces(prev, discoveredCwds, defaultCwd);
    }
    const nextState: PersistedWorkspaceState = {
      workspaces: prev.workspaces.filter((cwd) => cwd !== norm),
      dismissed: dedupePaths([...prev.dismissed, norm]),
    };
    await writePersistedState(nextState, writePath);
    return computeEffectiveWorkspaces(nextState, discoveredCwds, defaultCwd);
  });
}

/**
 * Atomically reorder workspaces on the host while preserving any workspaces
 * added concurrently in other tabs or discovered from session history.
 */
export async function reorderServerWorkspaces(
  order: string[],
  discoveredCwds: string[],
  defaultCwd: string,
): Promise<string[]> {
  const { readPath, writePath } = getWorkspacesPaths();
  return serializeFileWrite(writePath, async () => {
    const prev = await readPersistedState(readPath);
    const effective = computeEffectiveWorkspaces(prev, discoveredCwds, defaultCwd);
    const effectiveSet = new Set(effective);
    const ordered: string[] = [];
    const seen = new Set<string>();

    for (const raw of order) {
      const norm = normalizeWorkspacePath(raw);
      if (!norm || seen.has(norm) || !effectiveSet.has(norm)) continue;
      seen.add(norm);
      ordered.push(norm);
    }
    for (const cwd of effective) {
      if (!seen.has(cwd)) {
        seen.add(cwd);
        ordered.push(cwd);
      }
    }

    const nextState: PersistedWorkspaceState = {
      workspaces: ordered,
      dismissed: prev.dismissed,
    };
    await writePersistedState(nextState, writePath);
    return ordered;
  });
}

/**
 * Persist the user's current workspace list on the host and record any removed
 * previously-known, discovered, or default workspaces in `dismissed` so they
 * do not immediately reappear on reload.
 */
export async function saveServerWorkspaces(
  nextPaths: string[],
  discoveredCwds: string[],
  defaultCwd?: string,
): Promise<string[]> {
  const { readPath, writePath } = getWorkspacesPaths();
  return serializeFileWrite(writePath, async () => {
    const prev = await readPersistedState(readPath);
    const saved = dedupePaths(nextPaths).filter((cwd) => !isInternalManagedCwd(cwd));
    const savedSet = new Set(saved);

    const dismissedSet = new Set<string>();
    for (const cwd of prev.dismissed) {
      if (!savedSet.has(cwd)) dismissedSet.add(cwd);
    }
    for (const cwd of prev.workspaces) {
      if (!savedSet.has(cwd)) dismissedSet.add(cwd);
    }
    for (const raw of discoveredCwds) {
      const cwd = normalizeWorkspacePath(raw);
      if (cwd && !savedSet.has(cwd)) dismissedSet.add(cwd);
    }
    if (defaultCwd) {
      const normDefault = normalizeWorkspacePath(defaultCwd);
      if (normDefault && !savedSet.has(normDefault)) dismissedSet.add(normDefault);
    }

    const nextState: PersistedWorkspaceState = {
      workspaces: saved,
      dismissed: Array.from(dismissedSet),
    };
    await writePersistedState(nextState, writePath);
    return saved;
  });
}
