import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fileTreeStore, findNodeByPath } from '../store/fileTreeStore';
import { expandDirectory, loadFileTree, refreshFileTree, refreshNode, revealFileInTree } from './fileTree';

describe('revealFileInTree', () => {
  beforeEach(() => {
    fileTreeStore.setState({ workspaces: new Map() });
  });

  it('loads root and expands ancestor directories down to a nested file', async () => {
    const readDir = vi.fn(async (dir: string) => {
      switch (dir) {
        case '/repo':
          return [{ name: 'src', path: '/repo/src', kind: 'directory' as const }];
        case '/repo/src':
          return [{ name: 'components', path: '/repo/src/components', kind: 'directory' as const }];
        case '/repo/src/components':
          return [{ name: 'App.tsx', path: '/repo/src/components/App.tsx', kind: 'file' as const }];
        default:
          return [];
      }
    });

    fileTreeStore.getState().initWorkspace('/repo', readDir);

    const found = await revealFileInTree('/repo', '/repo/src/components/App.tsx');
    expect(found).toBe(true);

    const rootNodes = fileTreeStore.getState().workspaces.get('/repo')!.rootNodes;
    expect(findNodeByPath(rootNodes, '/repo/src')?.expanded).toBe(true);
    expect(findNodeByPath(rootNodes, '/repo/src/components')?.expanded).toBe(true);
    expect(findNodeByPath(rootNodes, '/repo/src/components/App.tsx')?.kind).toBe('file');
  });

  it('returns false without reading when target path is outside workspace cwd', async () => {
    const readDir = vi.fn(async () => []);
    fileTreeStore.getState().initWorkspace('/repo', readDir);

    const found = await revealFileInTree('/repo', '/other/secret.txt');
    expect(found).toBe(false);
    expect(readDir).not.toHaveBeenCalled();
  });

  it('reveals Windows files across mixed forward/backslash separators and drive-letter casing', async () => {
    const readDir = vi.fn(async (dir: string) => {
      switch (dir) {
        case 'C:\\repo':
          return [{ name: 'src', path: 'C:\\repo\\src', kind: 'directory' as const }];
        case 'C:\\repo\\src':
          return [{ name: 'App.tsx', path: 'C:\\repo\\src\\App.tsx', kind: 'file' as const }];
        default:
          return [];
      }
    });

    fileTreeStore.getState().initWorkspace('C:\\repo', readDir);

    const found = await revealFileInTree('C:\\repo', 'c:/repo/src/App.tsx');
    expect(found).toBe(true);

    const rootNodes = fileTreeStore.getState().workspaces.get('C:\\repo')!.rootNodes;
    expect(findNodeByPath(rootNodes, 'C:/repo/src')?.expanded).toBe(true);
    expect(findNodeByPath(rootNodes, 'c:/repo/src/App.tsx')?.path).toBe('C:\\repo\\src\\App.tsx');
  });

  it('ignores stale out-of-order refreshFileTree and refreshNode responses', async () => {
    const resolvers: Array<(nodes: Array<{ name: string; path: string; kind: 'file' | 'directory' }>) => void> = [];
    const readDir = vi.fn(
      () =>
        new Promise<Array<{ name: string; path: string; kind: 'file' | 'directory' }>>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    fileTreeStore.getState().initWorkspace('/repo', readDir);
    const slowLoad = loadFileTree('/repo');
    const fastRefresh = refreshFileTree('/repo');

    // Newer refresh resolves first with fresh files; older slow load resolves later with stale files
    resolvers[1]([{ name: 'fresh.ts', path: '/repo/fresh.ts', kind: 'file' }]);
    await fastRefresh;
    resolvers[0]([{ name: 'stale.ts', path: '/repo/stale.ts', kind: 'file' }]);
    await slowLoad;

    const rootNames = fileTreeStore.getState().workspaces.get('/repo')!.rootNodes.map((n) => n.name);
    expect(rootNames).toEqual(['fresh.ts']);

    // Stale refreshNode from before workspace remove + recreate is discarded
    const oldNodeRefresh = refreshNode('/repo', '/repo');
    fileTreeStore.getState().removeWorkspace('/repo');
    fileTreeStore.getState().initWorkspace('/repo', readDir);
    resolvers[2]([{ name: 'ghost.ts', path: '/repo/ghost.ts', kind: 'file' }]);
    await oldNodeRefresh;

    expect(fileTreeStore.getState().workspaces.get('/repo')!.rootNodes).toEqual([]);
  });

  it('discards stale expandDirectory responses after refreshFileTree and does not block re-created workspaces', async () => {
    const dirResolvers: Array<(nodes: Array<{ name: string; path: string; kind: 'file' | 'directory' }>) => void> = [];
    const readDir = vi.fn((dir: string) => {
      if (dir === '/repo') {
        return Promise.resolve([{ name: 'src', path: '/repo/src', kind: 'directory' as const }]);
      }
      return new Promise<Array<{ name: string; path: string; kind: 'file' | 'directory' }>>((resolve) => {
        dirResolvers.push(resolve);
      });
    });

    fileTreeStore.getState().initWorkspace('/repo', readDir);
    await loadFileTree('/repo');

    // Start expanding /repo/src, then refreshFileTree supersedes it
    const staleExpand = expandDirectory('/repo', '/repo/src');
    await refreshFileTree('/repo');

    // Stale expand finishes after refreshFileTree -> must NOT write old children into refreshed tree
    dirResolvers[0]([{ name: 'stale.ts', path: '/repo/src/stale.ts', kind: 'file' }]);
    await staleExpand;
    const afterRefresh = findNodeByPath(fileTreeStore.getState().workspaces.get('/repo')!.rootNodes, '/repo/src');
    expect(afterRefresh?.loaded).toBeFalsy();

    // Workspace remove + recreate while expand is in flight must not block new expand
    const preRemoveExpand = expandDirectory('/repo', '/repo/src');
    fileTreeStore.getState().removeWorkspace('/repo');
    fileTreeStore.getState().initWorkspace('/repo', readDir);
    await loadFileTree('/repo');

    const freshExpand = expandDirectory('/repo', '/repo/src');
    expect(dirResolvers).toHaveLength(3);
    dirResolvers[2]([{ name: 'fresh.ts', path: '/repo/src/fresh.ts', kind: 'file' }]);
    await freshExpand;
    dirResolvers[1]([{ name: 'zombie.ts', path: '/repo/src/zombie.ts', kind: 'file' }]);
    await preRemoveExpand;

    const finalSrc = findNodeByPath(fileTreeStore.getState().workspaces.get('/repo')!.rootNodes, '/repo/src');
    expect(finalSrc?.children?.map((c) => c.name)).toEqual(['fresh.ts']);
  });
});
