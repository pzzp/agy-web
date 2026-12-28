import { createStore } from 'zustand/vanilla';
import type { FileTreeNode, DirectoryReadHandler } from '../types';

export interface WorkspaceFileTreeState {
  rootNodes: FileTreeNode[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  directoryReader: DirectoryReadHandler | null;
}

interface FileTreeStoreState {
  workspaces: Map<string, WorkspaceFileTreeState>;

  initWorkspace: (cwd: string, directoryReader?: DirectoryReadHandler) => void;
  removeWorkspace: (cwd: string) => void;
  setReader: (cwd: string, fn: DirectoryReadHandler) => void;
  setLoading: (cwd: string, loading: boolean) => void;
  setError: (cwd: string, error: string | null) => void;
  setRootNodes: (cwd: string, nodes: FileTreeNode[]) => void;
  updateNode: (cwd: string, path: string, update: Partial<FileTreeNode>) => void;
  replaceChildren: (cwd: string, path: string, children: FileTreeNode[]) => void;
}

function getOrInit(
  workspaces: Map<string, WorkspaceFileTreeState>,
  cwd: string,
  directoryReader?: DirectoryReadHandler,
): WorkspaceFileTreeState {
  let ws = workspaces.get(cwd);
  if (!ws) {
    ws = {
      rootNodes: [],
      loaded: false,
      loading: false,
      error: null,
      directoryReader: directoryReader ?? null,
    };
    workspaces.set(cwd, ws);
  } else if (directoryReader && !ws.directoryReader) {
    ws = { ...ws, directoryReader };
    workspaces.set(cwd, ws);
  }
  return ws;
}

/**
 * Canonical cross-platform path form for equality/prefix matching:
 * converts backslashes to forward slashes, uppercases Windows drive letters,
 * and strips trailing slashes while preserving filesystem roots (`/` and `C:/`).
 */
export function canonicalFsPath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  let slash = trimmed.replace(/\\/g, '/');
  if (/^[a-z]:/.test(slash)) {
    slash = `${slash[0].toUpperCase()}${slash.slice(1)}`;
  }
  if (/^\/+$/.test(slash)) return '/';
  if (/^[A-Z]:\/+$/.test(slash)) return `${slash.slice(0, 2)}/`;
  return slash.replace(/\/+$/, '');
}

export function isFsPathPrefix(parentPath: string, childPath: string): boolean {
  const parent = canonicalFsPath(parentPath);
  const child = canonicalFsPath(childPath);
  if (!parent || !child || !child.startsWith(parent)) return false;
  if (child.length === parent.length) return true;
  if (parent.endsWith('/')) return true;
  return child[parent.length] === '/';
}

/**
 * Compare two absolute paths for equality across POSIX and Windows slash/drive
 * conventions, ignoring trailing path separators while preserving roots (`/` and `C:/`).
 */
export function isSameFsPath(a: string, b: string): boolean {
  return canonicalFsPath(a) === canonicalFsPath(b);
}

function findAndReplace(
  nodes: FileTreeNode[],
  path: string,
  updater: (node: FileTreeNode) => FileTreeNode,
): FileTreeNode[] {
  let changed = false;
  const result = nodes.map((node) => {
    // Direct match — apply update
    if (isSameFsPath(node.path, path)) {
      changed = true;
      return updater(node);
    }
    // Early exit: skip subtrees that cannot contain the target path
    if (!node.children || !isFsPathPrefix(node.path, path)) {
      return node;
    }
    const newChildren = findAndReplace(node.children, path, updater);
    // Only clone this node if a descendant was actually modified
    if (newChildren === node.children) return node;
    changed = true;
    return { ...node, children: newChildren };
  });
  return changed ? result : nodes;
}

export function findNodeByPath(
  nodes: FileTreeNode[],
  path: string,
): FileTreeNode | null {
  for (const node of nodes) {
    if (isSameFsPath(node.path, path)) return node;
    // Early exit: only recurse into subtrees that could contain the target path
    if (node.children && isFsPathPrefix(node.path, path)) {
      const found = findNodeByPath(node.children, path);
      if (found) return found;
    }
  }
  return null;
}

const workspaceGenerations = new Map<string, number>();

export function getWorkspaceTreeGeneration(cwd: string): number {
  return workspaceGenerations.get(cwd) ?? 0;
}

export const fileTreeStore = createStore<FileTreeStoreState>((set) => ({
  workspaces: new Map(),

  initWorkspace: (cwd, directoryReader) => {
    set((state) => {
      const workspaces = new Map(state.workspaces);
      getOrInit(workspaces, cwd, directoryReader);
      return { workspaces };
    });
  },

  removeWorkspace: (cwd) => {
    workspaceGenerations.set(cwd, (workspaceGenerations.get(cwd) ?? 0) + 1);
    set((state) => {
      const workspaces = new Map(state.workspaces);
      workspaces.delete(cwd);
      return { workspaces };
    });
  },

  setReader: (cwd, fn) => {
    set((state) => {
      const workspaces = new Map(state.workspaces);
      const ws = getOrInit(workspaces, cwd);
      workspaces.set(cwd, { ...ws, directoryReader: fn });
      return { workspaces };
    });
  },

  setLoading: (cwd, loading) => {
    set((state) => {
      const workspaces = new Map(state.workspaces);
      const ws = getOrInit(workspaces, cwd);
      workspaces.set(cwd, { ...ws, loading });
      return { workspaces };
    });
  },

  setError: (cwd, error) => {
    set((state) => {
      const workspaces = new Map(state.workspaces);
      const ws = getOrInit(workspaces, cwd);
      workspaces.set(cwd, { ...ws, error });
      return { workspaces };
    });
  },

  setRootNodes: (cwd, nodes) => {
    set((state) => {
      const workspaces = new Map(state.workspaces);
      const ws = getOrInit(workspaces, cwd);
      workspaces.set(cwd, {
        ...ws,
        rootNodes: nodes,
        loaded: true,
        loading: false,
        error: null,
      });
      return { workspaces };
    });
  },

  updateNode: (cwd, path, update) => {
    set((state) => {
      const workspaces = new Map(state.workspaces);
      const ws = getOrInit(workspaces, cwd);
      const rootNodes = findAndReplace(ws.rootNodes, path, (node) => ({
        ...node,
        ...update,
      }));
      workspaces.set(cwd, { ...ws, rootNodes });
      return { workspaces };
    });
  },

  replaceChildren: (cwd, path, children) => {
    set((state) => {
      const workspaces = new Map(state.workspaces);
      const ws = getOrInit(workspaces, cwd);
      // The workspace root itself is not a child node — `rootNodes` ARE the
      // root's children. A watcher reporting a change at the project root
      // (path === cwd) therefore must replace `rootNodes` directly rather than
      // search for a node whose `path` equals the cwd.
      const rootNodes = isSameFsPath(path, cwd)
        ? children
        : findAndReplace(ws.rootNodes, path, (node) => ({
            ...node,
            children,
            loaded: true,
          }));
      workspaces.set(cwd, { ...ws, rootNodes });
      return { workspaces };
    });
  },
}));
