import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fileTreeStore, findNodeByPath } from '../store/fileTreeStore';
import { revealFileInTree } from './fileTree';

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
});
