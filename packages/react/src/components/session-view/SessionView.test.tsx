import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FILE_VIEWER_SESSION_KEY, fileViewerStore } from '@acp-components/core';
import type { Platform } from '../../context/PlatformContext';
import { PlatformContext } from '../../context/PlatformContext';
import { gitDiffViewerStore } from '../../hooks/useGitDiffViewer';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { SessionView } from './SessionView';

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock('./SessionPanes', () => ({
  SessionPanes: ({ headerExtras, onNavigateFile }: {
    headerExtras?: React.ReactNode;
    onNavigateFile?: (path: string) => void;
  }) => (
    <div data-testid="session-panes" data-can-navigate={String(!!onNavigateFile)}>
      {headerExtras}
    </div>
  ),
}));

vi.mock('./SessionPanel', () => ({
  SessionPanel: ({
    showFilesTab,
    panelWidth,
    activeTabId,
  }: {
    showFilesTab?: boolean;
    panelWidth?: number;
    activeTabId?: string;
  }) => (
    <div
      data-testid="session-panel"
      data-show-files={String(showFilesTab)}
      data-panel-width={String(panelWidth)}
      data-active-tab={activeTabId ?? ''}
    />
  ),
}));

vi.mock('../file-viewer/FileViewer', () => ({
  FileViewer: ({ expanded, onToggleExpand }: { expanded?: boolean; onToggleExpand?: () => void }) => (
    <div data-testid="file-viewer" data-expanded={String(!!expanded)}>
      {onToggleExpand && (
        <button type="button" onClick={onToggleExpand}>toggle-expand</button>
      )}
    </div>
  ),
}));

vi.mock('../terminal-panel/WebTerminalPanel', () => ({
  WebTerminalPanel: ({ sessionId, visible }: { sessionId?: string | null; visible?: boolean }) => (
    <div
      data-testid="web-terminal-panel"
      data-session-id={sessionId ?? ''}
      data-visible={String(Boolean(visible))}
    />
  ),
}));

beforeEach(() => {
  fileViewerStore.setState({
    activeSessionId: DEFAULT_FILE_VIEWER_SESSION_KEY,
    sessions: {},
    openFiles: [],
    activeFilePath: null,
    revealLine: null,
    dirtyContents: {},
  });
  gitDiffViewerStore.setState({
    activeSessionId: DEFAULT_FILE_VIEWER_SESSION_KEY,
    sessions: {},
    activeDiff: null,
    loading: false,
    error: null,
  });
  workbenchUiStore.setState({
    rightPanelOpen: false,
    rightPanelTab: 'files',
    sessionFilePanels: {},
    terminalOpen: false,
    terminalMounted: false,
    sessionTerminals: {},
    mountedTerminalSessions: [],
  });
});

const storage = () => ({
  getItem: async () => null,
  setItem: async () => {},
  removeItem: async () => {},
});

function renderWithPlatform(platform: Platform) {
  return render(
    <PlatformContext.Provider value={platform}>
      <SessionView sessionId={null} />
    </PlatformContext.Provider>,
  );
}

describe('SessionView platform capabilities', () => {
  it('hides file UI and navigation when the host has no file-system capability', () => {
    renderWithPlatform({ platform: 'web', os: undefined, storage });

    expect(screen.queryByTestId('session-panel')).toBeNull();
    expect(screen.getByTestId('session-panes').getAttribute('data-can-navigate')).toBe('false');
    expect(screen.queryByRole('button', { name: 'sessionView.collapse' })).toBeNull();
  });

  it('keeps the built-in Files panel closed by default and opens it on explicit toggle', () => {
    renderWithPlatform({
      platform: 'desktop',
      os: 'windows',
      storage,
      fs: {
        readDirectory: async () => [],
        readFileContent: async () => '',
      },
    });

    expect(screen.getByTestId('session-panes').getAttribute('data-can-navigate')).toBe('true');
    expect(screen.queryByTestId('session-panel')).toBeNull();
    expect(screen.queryByTestId('file-viewer')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'sessionView.expand' }));
    expect(screen.getByTestId('session-panel').getAttribute('data-show-files')).toBe('true');
  });

  it('mounts dedicated FileViewer without opening the collapsed FileTree panel and unmounts when closed', () => {
    renderWithPlatform({
      platform: 'web',
      os: 'linux',
      storage,
      fs: {
        readDirectory: async () => [],
        readFileContent: async () => 'hello',
      },
    });

    expect(screen.queryByTestId('file-viewer')).toBeNull();
    expect(screen.queryByTestId('session-panel')).toBeNull();

    act(() => {
      fileViewerStore.getState().addTab('/root/demo.ts', 'typescript');
    });

    const viewer = screen.getByTestId('file-viewer');
    expect(viewer.getAttribute('data-expanded')).toBe('false');
    // FileTree drawer stays closed even when a file is opened
    expect(screen.queryByTestId('session-panel')).toBeNull();

    fireEvent.click(screen.getByText('toggle-expand'));
    expect(screen.getByTestId('file-viewer').getAttribute('data-expanded')).toBe('true');

    // Explicit toggle still opens FileTree alongside the compact 280px panel
    fireEvent.click(screen.getByRole('button', { name: 'sessionView.expand' }));
    expect(screen.getByTestId('session-panel').getAttribute('data-panel-width')).toBe('280');

    act(() => {
      fileViewerStore.getState().closeTab('/root/demo.ts');
    });
    expect(screen.queryByTestId('file-viewer')).toBeNull();
    expect(screen.getByTestId('session-panel').getAttribute('data-panel-width')).toBe('280');
  });

  it('tracks terminal visibility independently per sessionId and follows session switches', () => {
    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage,
      webTerminal: { getWsUrl: () => 'ws://localhost/term' },
    };

    const { rerender } = render(
      <PlatformContext.Provider value={platform}>
        <SessionView sessionId="sess-1" />
      </PlatformContext.Provider>,
    );

    expect(screen.queryByTestId('web-terminal-panel')).toBeNull();

    // Open terminal in sess-1
    fireEvent.click(screen.getByRole('button', { name: /Toggle terminal|切换终端/ }));
    expect(screen.getByTestId('web-terminal-panel').getAttribute('data-session-id')).toBe('sess-1');
    expect(screen.getByTestId('web-terminal-panel').getAttribute('data-visible')).toBe('true');

    // Switch to sess-2 -> panel stays mounted (preserving sess-1 PTYs) but hidden for sess-2
    rerender(
      <PlatformContext.Provider value={platform}>
        <SessionView sessionId="sess-2" />
      </PlatformContext.Provider>,
    );
    expect(screen.getByTestId('web-terminal-panel').getAttribute('data-session-id')).toBe('sess-2');
    expect(screen.getByTestId('web-terminal-panel').getAttribute('data-visible')).toBe('false');

    // Switch back to sess-1 -> terminal automatically reappears
    rerender(
      <PlatformContext.Provider value={platform}>
        <SessionView sessionId="sess-1" />
      </PlatformContext.Provider>,
    );
    expect(screen.getByTestId('web-terminal-panel').getAttribute('data-session-id')).toBe('sess-1');
    expect(screen.getByTestId('web-terminal-panel').getAttribute('data-visible')).toBe('true');
  });

  it('binds right file panel, open files, viewer expansion, and git diff per sessionId', async () => {
    const readFileContent = vi.fn(async (p: string) => `content:${p}`);
    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage,
      fs: {
        readDirectory: async () => [],
        readFileContent,
      },
    };
    fileViewerStore.getState().setFileContentReader(readFileContent);

    const { rerender } = render(
      <PlatformContext.Provider value={platform}>
        <SessionView sessionId="sess-1" />
      </PlatformContext.Provider>,
    );

    // Open right panel on 'changes' tab + open a file + expand viewer in sess-1
    act(() => {
      workbenchUiStore.getState().openSessionRightPanel('sess-1', 'changes');
      fileViewerStore.getState().addTab('/ws1/a.ts', 'typescript');
      fileViewerStore.getState().setFileContent('/ws1/a.ts', 'const a = 1;');
      fileViewerStore.getState().setActiveFilePath('/ws1/a.ts');
    });
    expect(screen.getByTestId('session-panel').getAttribute('data-active-tab')).toBe('changes');
    expect(screen.getByTestId('file-viewer')).toBeTruthy();

    fireEvent.click(screen.getByText('toggle-expand'));
    expect(screen.getByTestId('file-viewer').getAttribute('data-expanded')).toBe('true');

    // Switch to sess-2 -> right panel and FileViewer are clean (not leaking sess-1)
    rerender(
      <PlatformContext.Provider value={platform}>
        <SessionView sessionId="sess-2" />
      </PlatformContext.Provider>,
    );
    expect(screen.queryByTestId('session-panel')).toBeNull();
    expect(screen.queryByTestId('file-viewer')).toBeNull();
    expect(fileViewerStore.getState().openFiles).toEqual([]);

    // Open a different file in sess-2
    act(() => {
      fileViewerStore.getState().addTab('/ws2/b.ts', 'typescript');
      fileViewerStore.getState().setFileContent('/ws2/b.ts', 'const b = 2;');
      fileViewerStore.getState().setActiveFilePath('/ws2/b.ts');
    });
    expect(screen.getByTestId('file-viewer').getAttribute('data-expanded')).toBe('false');

    // Switch back to sess-1 -> sess-1's panel tab, file, and expanded state return
    rerender(
      <PlatformContext.Provider value={platform}>
        <SessionView sessionId="sess-1" />
      </PlatformContext.Provider>,
    );
    expect(screen.getByTestId('session-panel').getAttribute('data-active-tab')).toBe('changes');
    expect(screen.getByTestId('file-viewer').getAttribute('data-expanded')).toBe('true');
    expect(fileViewerStore.getState().openFiles.map((f) => f.path)).toEqual(['/ws1/a.ts']);

    // Persisted openFiles for an unvisited session hydrate lazily when visited
    act(() => {
      workbenchUiStore.getState().setSessionOpenFiles('sess-3', ['/ws3/c.ts'], '/ws3/c.ts');
    });
    rerender(
      <PlatformContext.Provider value={platform}>
        <SessionView sessionId="sess-3" />
      </PlatformContext.Provider>,
    );
    await waitFor(() => {
      expect(fileViewerStore.getState().openFiles.map((f) => f.path)).toEqual(['/ws3/c.ts']);
      expect(fileViewerStore.getState().openFiles[0]?.content).toBe('content:/ws3/c.ts');
    });
  });
});
