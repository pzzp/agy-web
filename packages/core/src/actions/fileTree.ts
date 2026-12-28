import {
  canonicalFsPath,
  fileTreeStore,
  findNodeByPath,
  getWorkspaceTreeGeneration,
  isSameFsPath,
} from '../store/fileTreeStore';
import type { FileTreeNode, DirectoryReadHandler } from '../types';

// ---- Concurrency guards ----
const _pendingExpands = new Set<string>();
const _treeOpSeq = new Map<string, number>();
const _nodeOpSeq = new Map<string, number>();

function bumpTreeOpSeq(cwd: string): number {
  const next = (_treeOpSeq.get(cwd) ?? 0) + 1;
  _treeOpSeq.set(cwd, next);
  return next;
}

function bumpNodeOpSeq(cwd: string, path: string): number {
  const key = `${cwd}::${canonicalFsPath(path)}`;
  const next = (_nodeOpSeq.get(key) ?? 0) + 1;
  _nodeOpSeq.set(key, next);
  return next;
}

function isLatestTreeOp(cwd: string, seq: number, gen: number): boolean {
  return (
    fileTreeStore.getState().workspaces.has(cwd) &&
    getWorkspaceTreeGeneration(cwd) === gen &&
    _treeOpSeq.get(cwd) === seq
  );
}

function isLatestNodeOp(
  cwd: string,
  path: string,
  nodeSeq: number,
  treeSeq: number,
  gen: number,
): boolean {
  const key = `${cwd}::${canonicalFsPath(path)}`;
  return (
    fileTreeStore.getState().workspaces.has(cwd) &&
    getWorkspaceTreeGeneration(cwd) === gen &&
    (_treeOpSeq.get(cwd) ?? 0) === treeSeq &&
    _nodeOpSeq.get(key) === nodeSeq
  );
}

// ---- Helpers ----

function getReader(cwd: string): DirectoryReadHandler {
  const fn = fileTreeStore.getState().workspaces.get(cwd)?.directoryReader;
  if (!fn) {
    throw new Error(
      `DirectoryReadHandler not registered for workspace "${cwd}". ` +
      'Register a reader via Platform.readDirectory (mounted automatically by <PlatformFileTreeAuto>) or fileTreeStore.setReader before loading the tree.'
    );
  }
  return fn;
}

function collectExpandedPaths(nodes: FileTreeNode[]): string[] {
  const paths: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'directory' && node.expanded && node.children) {
      paths.push(canonicalFsPath(node.path));
      paths.push(...collectExpandedPaths(node.children));
    }
  }
  return paths;
}

/**
 * Recursively refresh expanded subdirectories (BFS by tree level).
 * Only directories whose parent was successfully refreshed are re-read,
 * preventing stale data from disconnected subtrees.
 */
async function refreshExpanded(
  readDir: DirectoryReadHandler,
  nodes: FileTreeNode[],
  expandedPaths: Set<string>,
): Promise<FileTreeNode[]> {
  if (expandedPaths.size === 0) return nodes;

  // Collect expanded nodes at current level
  const toRefresh: Array<{ index: number; node: FileTreeNode }> = [];
  for (let i = 0; i < nodes.length; i++) {
    if (expandedPaths.has(canonicalFsPath(nodes[i].path)) && nodes[i].kind === 'directory') {
      toRefresh.push({ index: i, node: nodes[i] });
    }
  }

  if (toRefresh.length === 0) return nodes;

  // Read all expanded directories at this level in parallel
  const readResults = await Promise.allSettled(
    toRefresh.map(({ node }) => readDir(node.path)),
  );

  // Build updated nodes array
  let result = nodes;
  let copied = false;
  for (let i = 0; i < toRefresh.length; i++) {
    const { index, node } = toRefresh[i];
    const settled = readResults[i];
    if (settled.status === 'fulfilled') {
      if (!copied) {
        result = [...nodes];
        copied = true;
      }
      // Recurse into next level
      const children = await refreshExpanded(readDir, settled.value, expandedPaths);
      result[index] = {
        ...node,
        children,
        expanded: true,
        loaded: true,
      };
    }
    // On rejection: keep old children — better than losing the subtree entirely
  }

  return result;
}

// ---- Public Actions ----

/** Load the file tree root for a workspace. */
export async function loadFileTree(cwd: string): Promise<void> {
  const readDir = getReader(cwd);
  const store = fileTreeStore.getState();
  const gen = getWorkspaceTreeGeneration(cwd);
  const seq = bumpTreeOpSeq(cwd);
  store.setLoading(cwd, true);
  store.setError(cwd, null);
  try {
    const nodes = await readDir(cwd);
    if (!isLatestTreeOp(cwd, seq, gen)) return;
    store.setRootNodes(cwd, nodes);
  } catch (err) {
    if (!isLatestTreeOp(cwd, seq, gen)) return;
    store.setLoading(cwd, false);
    store.setError(cwd, err instanceof Error ? err.message : 'Failed to load file tree');
  }
}

/** Expand a directory node, loading its children if not already loaded. */
export async function expandDirectory(cwd: string, path: string): Promise<void> {
  const readDir = getReader(cwd);
  const store = fileTreeStore.getState();
  const ws = store.workspaces.get(cwd);
  if (!ws) return;

  // Skip if already loaded
  const node = findNodeByPath(ws.rootNodes, path);
  const targetPath = node?.path ?? path;
  if (node?.loaded) {
    store.updateNode(cwd, targetPath, { expanded: true });
    return;
  }

  // Concurrency guard scoped by workspace generation and tree revision so
  // refreshes or workspace remove+recreate never block or receive stale writes.
  const gen = getWorkspaceTreeGeneration(cwd);
  const treeSeq = _treeOpSeq.get(cwd) ?? 0;
  const expandKey = `${gen}::${treeSeq}::${cwd}::${canonicalFsPath(targetPath)}`;
  if (_pendingExpands.has(expandKey)) return;

  const nodeSeq = bumpNodeOpSeq(cwd, targetPath);
  store.updateNode(cwd, targetPath, { expanded: true });
  _pendingExpands.add(expandKey);
  try {
    const children = await readDir(targetPath);
    if (!isLatestNodeOp(cwd, targetPath, nodeSeq, treeSeq, gen)) return;
    const currentWs = fileTreeStore.getState().workspaces.get(cwd);
    if (!currentWs) return;
    const currentNode = findNodeByPath(currentWs.rootNodes, targetPath);
    if (currentNode && !currentNode.loaded) {
      store.replaceChildren(cwd, targetPath, children);
    }
  } catch {
    /* ignore individual expansion failures */
  } finally {
    _pendingExpands.delete(expandKey);
  }
}

/** Collapse a directory node. */
export function collapseDirectory(cwd: string, path: string): void {
  fileTreeStore.getState().updateNode(cwd, path, { expanded: false });
}

/**
 * Refresh the entire file tree for a workspace, preserving expanded state.
 * Expanded subdirectories are re-read from disk, not just restored from old state.
 */
export async function refreshFileTree(cwd: string): Promise<void> {
  const readDir = getReader(cwd);
  const store = fileTreeStore.getState();
  const ws = store.workspaces.get(cwd);
  if (!ws) return;

  const expandedPaths = new Set(collectExpandedPaths(ws.rootNodes));
  const gen = getWorkspaceTreeGeneration(cwd);
  const seq = bumpTreeOpSeq(cwd);

  store.setLoading(cwd, true);
  store.setError(cwd, null);
  try {
    // Read root level
    const nodes = await readDir(cwd);
    if (!isLatestTreeOp(cwd, seq, gen)) return;
    // Recursively refresh all expanded subdirectories
    const refreshed = await refreshExpanded(readDir, nodes, expandedPaths);
    if (!isLatestTreeOp(cwd, seq, gen)) return;
    store.setRootNodes(cwd, refreshed);
  } catch (err) {
    if (!isLatestTreeOp(cwd, seq, gen)) return;
    store.setLoading(cwd, false);
    store.setError(cwd, err instanceof Error ? err.message : 'Failed to refresh file tree');
  }
}

/** Refresh children of a single directory node. */
export async function refreshNode(cwd: string, path: string): Promise<void> {
  const readDir = getReader(cwd);
  const store = fileTreeStore.getState();
  const ws = store.workspaces.get(cwd);
  if (!ws) return;
  const gen = getWorkspaceTreeGeneration(cwd);
  const treeSeq = isSameFsPath(path, cwd) ? bumpTreeOpSeq(cwd) : (_treeOpSeq.get(cwd) ?? 0);
  const nodeSeq = bumpNodeOpSeq(cwd, path);
  try {
    const children = await readDir(path);
    if (!isLatestNodeOp(cwd, path, nodeSeq, treeSeq, gen)) return;
    store.replaceChildren(cwd, path, children);
  } catch (err) {
    if (!isLatestNodeOp(cwd, path, nodeSeq, treeSeq, gen)) return;
    const message = err instanceof Error ? err.message : String(err);
    store.setError(cwd, `Failed to refresh "${path}": ${message}`);
  }
}

/**
 * Expand all ancestor directories from `cwd` down to `targetPath` so the
 * target file node becomes visible in the tree. Returns `true` if the target
 * falls within `cwd` and exists in the loaded tree.
 */
export async function revealFileInTree(cwd: string, targetPath: string): Promise<boolean> {
  if (!cwd || !targetPath) return false;
  const ws = fileTreeStore.getState().workspaces.get(cwd);
  if (!ws?.directoryReader) return false;

  const canonCwd = canonicalFsPath(cwd);
  const canonTarget = canonicalFsPath(targetPath);
  if (!canonCwd || !canonTarget) return false;

  let rel: string;
  if (canonCwd.endsWith('/')) {
    if (!canonTarget.startsWith(canonCwd)) return false;
    rel = canonTarget.slice(canonCwd.length);
  } else if (canonTarget.startsWith(`${canonCwd}/`)) {
    rel = canonTarget.slice(canonCwd.length + 1);
  } else {
    return false;
  }

  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  const latestBeforeLoad = fileTreeStore.getState().workspaces.get(cwd);
  if (latestBeforeLoad && !latestBeforeLoad.loaded) {
    await loadFileTree(cwd);
  }

  let currentCanon = canonCwd;
  for (let i = 0; i < segments.length - 1; i++) {
    currentCanon = currentCanon.endsWith('/')
      ? `${currentCanon}${segments[i]}`
      : `${currentCanon}/${segments[i]}`;
    const latestWs = fileTreeStore.getState().workspaces.get(cwd);
    const node = latestWs ? findNodeByPath(latestWs.rootNodes, currentCanon) : null;
    if (!node || node.kind !== 'directory') break;
    if (!node.expanded || !node.loaded) {
      await expandDirectory(cwd, node.path);
    }
  }

  const finalWs = fileTreeStore.getState().workspaces.get(cwd);
  return !!(finalWs && findNodeByPath(finalWs.rootNodes, canonTarget));
}
