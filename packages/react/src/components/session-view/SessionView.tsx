import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { CodeOutlined, MenuFoldOutlined, MenuUnfoldOutlined } from '@ant-design/icons';
import { useStore } from 'zustand/react';
import { fileViewerStore, restoreSessionFiles } from '@acp-components/core';
import type { SessionId } from '@acp-components/core';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useFileViewer } from '../../hooks/useFileViewer';
import { gitDiffViewerStore } from '../../hooks/useGitDiffViewer';
import { resolveTerminalSessionKey, workbenchUiStore } from '../../hooks/useWorkbenchUi';
import type { RightPanelTabId } from '../../hooks/useWorkbenchUi';
import { useResizable } from '../../hooks/useResizable';
import { useI18n } from '../../i18n';
import { usePlatform } from '../../context/PlatformContext';
import { FileViewer } from '../file-viewer/FileViewer';
import { WebTerminalPanel } from '../terminal-panel/WebTerminalPanel';
import { ResizeHandle } from '../workbench/ResizeHandle';
import { SessionPanes } from './SessionPanes';
import { SessionPanel } from './SessionPanel';
import type { SessionViewTab, SessionViewTabId } from './SessionPanel';
import paneStyles from './session-panes.module.scss';
import styles from './session-view.module.scss';

// ---------------------------------------------------------------------------
// Types (re-exported from SessionPanel for backward-compatible public API)
// ---------------------------------------------------------------------------

export type { SessionViewTab, SessionViewTabId } from './SessionPanel';
export { SESSION_VIEW_TAB_FILES } from './SessionPanel';

export interface SessionViewProps {
  /** Active session id — passed through to SessionPanes */
  sessionId: SessionId | null;
  /** Host-injected tabs (terminal, diff, etc.). Appear after the built-ins. */
  tabs?: SessionViewTab[];
  /** Controlled active tab id. Defaults to 'files'. */
  activeTabId?: SessionViewTabId;
  onActiveTabChange?: (id: SessionViewTabId) => void;
  /** Controlled panel expansion. Defaults to true. */
  panelOpen?: boolean;
  onPanelOpenChange?: (open: boolean) => void;
  /** Initial panel width in px (default 280) */
  panelWidth?: number;
  /** Default panel width restored on double-click reset (defaults to initial panelWidth) */
  defaultPanelWidth?: number;
  minPanelWidth?: number;
  maxPanelWidth?: number;
  onPanelWidthChange?: (width: number) => void;
  /** Toggle the built-in Files tab (file tree) */
  showFilesTab?: boolean;
  /** Extra class on the root */
  className?: string;
  /** Override the file-open handler passed down to ChatView / SessionPanel. */
  onNavigateFile?: (path: string, line?: number | null) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Derive the cwd of the active session (falling back to its workspace key). */
function useActiveCwd(sessionId: SessionId | null): string | null {
  return useAcpStore((s) => {
    if (!sessionId) return null;
    for (const [cwd, ws] of s.workspaces) {
      const meta = ws.sessions.get(sessionId);
      if (meta) return meta.cwd || cwd;
    }
    return null;
  });
}

// ---------------------------------------------------------------------------
// SessionView — orchestrates SessionPanes (left) + SessionPanel (right)
// ---------------------------------------------------------------------------

export function SessionView({
  sessionId,
  tabs,
  activeTabId,
  onActiveTabChange,
  panelOpen,
  onPanelOpenChange,
  panelWidth = 280,
  defaultPanelWidth,
  minPanelWidth = 220,
  maxPanelWidth = 520,
  onPanelWidthChange,
  showFilesTab = true,
  className,
  onNavigateFile,
}: SessionViewProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = usePlatform();
  const { openFiles, openFile: navigateFile } = useFileViewer();
  const hasActiveDiff = gitDiffViewerStore((s) => Boolean(s.activeDiff || s.loading || s.error));
  const hasWebTerminal = Boolean(platform.webTerminal);
  const sessionKey = resolveTerminalSessionKey(sessionId);
  const terminalOpen = workbenchUiStore(
    (s) => s.sessionTerminals[sessionKey]?.open ?? false,
  );
  const hasMountedTerminals = workbenchUiStore((s) => s.mountedTerminalSessions.length > 0);
  const terminalHeight = workbenchUiStore((s) => s.terminalHeight);
  const activeWorkbenchView = workbenchUiStore((s) => s.activeWorkbenchView);
  const setTerminalHeight = workbenchUiStore((s) => s.setTerminalHeight);
  const ensureSessionTerminalMounted = workbenchUiStore((s) => s.ensureSessionTerminalMounted);
  const toggleSessionTerminal = workbenchUiStore((s) => s.toggleSessionTerminal);
  const setSessionTerminalOpen = workbenchUiStore((s) => s.setSessionTerminalOpen);
  const toggleTerminal = useCallback(
    () => toggleSessionTerminal(sessionKey),
    [toggleSessionTerminal, sessionKey],
  );

  // Switch FileViewer and GitDiffViewer contexts synchronously before paint so
  // switching sessions immediately shows each session's own open files & diff.
  useLayoutEffect(() => {
    fileViewerStore.getState().setSessionContext(sessionKey);
    gitDiffViewerStore.getState().setSessionContext(sessionKey);
  }, [sessionKey]);

  const fileContentReader = useStore(fileViewerStore, (s) => s.fileContentReader);
  const hydratedFileSessionsRef = useRef<Set<string>>(new Set());

  // Lazily restore persisted open file tabs for a session on first visit after reload.
  useEffect(() => {
    if (!fileContentReader || platform.openExternalEditor) return;
    if (fileViewerStore.getState().activeSessionId !== sessionKey) return;
    if (hydratedFileSessionsRef.current.has(sessionKey)) return;
    hydratedFileSessionsRef.current.add(sessionKey);
    const saved = workbenchUiStore.getState().sessionFilePanels[sessionKey];
    if (saved && saved.openFiles.length > 0 && fileViewerStore.getState().openFiles.length === 0) {
      restoreSessionFiles(saved.openFiles, saved.activeFilePath);
    }
  }, [sessionKey, fileContentReader, platform.openExternalEditor]);

  // Persist active session's open file tabs & active file path across switches/reloads.
  const activeFilePath = useStore(fileViewerStore, (s) => s.activeFilePath);
  useEffect(() => {
    const viewerState = fileViewerStore.getState();
    if (viewerState.activeSessionId !== sessionKey) return;
    const saved = workbenchUiStore.getState().sessionFilePanels[sessionKey];
    if (
      viewerState.openFiles.length === 0 &&
      !hydratedFileSessionsRef.current.has(sessionKey) &&
      (saved?.openFiles.length ?? 0) > 0
    ) {
      // Wait for initial post-reload hydration before clearing persisted tabs.
      return;
    }
    workbenchUiStore.getState().setSessionOpenFiles(
      sessionKey,
      viewerState.openFiles.map((f) => f.path),
      viewerState.activeFilePath,
    );
  }, [sessionKey, openFiles, activeFilePath]);

  // Mount persisted open terminals lazily only once the user visits that session.
  useEffect(() => {
    if (hasWebTerminal && terminalOpen) {
      ensureSessionTerminalMounted(sessionKey);
    }
  }, [hasWebTerminal, terminalOpen, sessionKey, ensureSessionTerminalMounted]);
  const storeRightPanelOpen = workbenchUiStore(
    (s) => s.sessionFilePanels[sessionKey]?.open ?? false,
  );
  const storeRightPanelTab = workbenchUiStore(
    (s) => s.sessionFilePanels[sessionKey]?.tab ?? 'files',
  );
  const viewerExpanded = workbenchUiStore(
    (s) => Boolean(s.sessionFilePanels[sessionKey]?.viewerExpanded),
  );
  const setSessionRightPanelOpen = workbenchUiStore((s) => s.setSessionRightPanelOpen);
  const setSessionRightPanelTab = workbenchUiStore((s) => s.setSessionRightPanelTab);
  const setSessionViewerExpanded = workbenchUiStore((s) => s.setSessionViewerExpanded);
  const canNavigateFiles = !!(onNavigateFile || platform.fs || platform.openExternalEditor);
  const resolvedNavigateFile = canNavigateFiles ? onNavigateFile ?? navigateFile : undefined;
  const resolvedShowFilesTab = showFilesTab && !!platform.fs;
  const hasPanelTabs =
    resolvedShowFilesTab ||
    !!platform.git ||
    !!platform.sessionInspector?.getArtifacts ||
    !!platform.fs?.searchContent ||
    (tabs?.length ?? 0) > 0;

  // Dedicated FileViewer pane width is tracked independently from the compact
  // FileTree panel, so closing all files restores chat full width without
  // bloating the file tree sidebar.
  const viewerResize = useResizable({
    initialWidth: 560,
    minWidth: 320,
    maxWidth: 1200,
    direction: 'right',
  });

  const showFileViewer =
    canNavigateFiles && !platform.openExternalEditor && (openFiles.length > 0 || hasActiveDiff);
  const effectiveExpanded = showFileViewer && viewerExpanded;

  useEffect(() => {
    if (!showFileViewer && viewerExpanded && fileViewerStore.getState().activeSessionId === sessionKey) {
      setSessionViewerExpanded(sessionKey, false);
    }
  }, [showFileViewer, viewerExpanded, sessionKey, setSessionViewerExpanded]);

  // Panel expansion (controlled or backed by session-bound workbenchUiStore so
  // global shortcuts & Command Palette operate on the active session).
  const resolvedActiveTabId: SessionViewTabId = activeTabId ?? storeRightPanelTab;
  const handleActiveTabChange = useCallback(
    (id: SessionViewTabId) => {
      if (
        activeTabId === undefined &&
        (id === 'files' || id === 'changes' || id === 'artifacts' || id === 'search')
      ) {
        setSessionRightPanelTab(sessionKey, id as RightPanelTabId);
      }
      onActiveTabChange?.(id);
    },
    [activeTabId, sessionKey, setSessionRightPanelTab, onActiveTabChange],
  );
  const isOpen = panelOpen ?? storeRightPanelOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (panelOpen === undefined) setSessionRightPanelOpen(sessionKey, next);
      onPanelOpenChange?.(next);
    },
    [panelOpen, sessionKey, setSessionRightPanelOpen, onPanelOpenChange],
  );

  // Derive the cwd of the workspace holding the active session
  const cwd = useActiveCwd(sessionId);

  // Maintain backwards compatibility with legacy CustomEvent dispatchers
  useEffect(() => {
    const onToggleTerminal = () => {
      if (hasWebTerminal) toggleTerminal();
    };
    const onTogglePanel = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: string }>).detail;
      if (detail?.tab) {
        setOpen(true);
        handleActiveTabChange(detail.tab);
      } else {
        setOpen(!isOpen);
      }
    };
    window.addEventListener('acp:toggle-terminal', onToggleTerminal);
    window.addEventListener('acp:toggle-panel', onTogglePanel);
    return () => {
      window.removeEventListener('acp:toggle-terminal', onToggleTerminal);
      window.removeEventListener('acp:toggle-panel', onTogglePanel);
    };
  }, [hasWebTerminal, isOpen, setOpen, handleActiveTabChange, toggleTerminal]);

  const showPanel = isOpen && hasPanelTabs;

  const rootCls = [styles.acpSessionView, className || '']
    .filter(Boolean)
    .join(' ');

  const chatCls = [
    styles.acpSessionViewChat,
    effectiveExpanded ? styles.acpSessionViewChatHidden : '',
  ]
    .filter(Boolean)
    .join(' ');

  const viewerCls = [
    styles.acpSessionViewViewer,
    effectiveExpanded ? styles.acpSessionViewViewerExpanded : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={rootCls}
      role="application"
      aria-label={t('sessionView.ariaLabel')}
    >
      <div className={chatCls}>
        <div style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0', minHeight: 0, overflow: 'hidden' }}>
          <div style={{ display: 'flex', flex: '1 1 0', minHeight: 0, overflow: 'hidden' }}>
            <SessionPanes
              sessionId={sessionId}
              onNavigateFile={resolvedNavigateFile}
              headerExtras={(hasWebTerminal || hasPanelTabs) ? (
                <>
                  {hasWebTerminal && (
                    <button
                      type="button"
                      className={paneStyles.acpSplitPaneBtn}
                      onClick={toggleTerminal}
                      aria-expanded={terminalOpen}
                      aria-label={isZh ? '切换终端' : 'Toggle terminal'}
                      title={isZh ? '切换内嵌终端' : 'Toggle terminal'}
                    >
                      <CodeOutlined />
                    </button>
                  )}
                  {hasPanelTabs && (
                    <button
                      type="button"
                      className={paneStyles.acpSplitPaneBtn}
                      onClick={() => setOpen(!isOpen)}
                      aria-expanded={isOpen}
                      aria-label={isOpen ? t('sessionView.collapse') : t('sessionView.expand')}
                      title={isOpen ? t('sessionView.collapse') : t('sessionView.expand')}
                    >
                      {isOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
                    </button>
                  )}
                </>
              ) : undefined}
            />
          </div>
          {hasWebTerminal && (terminalOpen || hasMountedTerminals) && (
            <WebTerminalPanel
              sessionId={sessionId}
              cwd={cwd}
              cwdPending={Boolean(sessionId) && !cwd}
              height={terminalHeight}
              visible={terminalOpen && activeWorkbenchView === 'sessions'}
              onHeightChange={setTerminalHeight}
              onClose={() => setSessionTerminalOpen(sessionKey, false)}
            />
          )}
        </div>
      </div>
      {showFileViewer && (
        <>
          {!effectiveExpanded && (
            <ResizeHandle
              {...viewerResize.handleProps}
              isResizing={viewerResize.isResizing}
              aria-label={t('sessionView.resizeFilesSplit')}
              aria-valuenow={viewerResize.width}
              aria-valuemin={320}
              aria-valuemax={1200}
            />
          )}
          <section
            className={viewerCls}
            aria-label={t('sessionView.tabOpenedFiles')}
            style={effectiveExpanded ? undefined : { width: viewerResize.width }}
          >
            <FileViewer
              expanded={effectiveExpanded}
              onToggleExpand={() => setSessionViewerExpanded(sessionKey, !viewerExpanded)}
            />
          </section>
        </>
      )}
      {showPanel && (
        <SessionPanel
          cwd={cwd}
          sessionId={sessionId}
          tabs={tabs}
          activeTabId={resolvedActiveTabId}
          onActiveTabChange={handleActiveTabChange}
          showFilesTab={resolvedShowFilesTab}
          panelWidth={panelWidth}
          defaultPanelWidth={defaultPanelWidth}
          minPanelWidth={minPanelWidth}
          maxPanelWidth={maxPanelWidth}
          onPanelWidthChange={onPanelWidthChange}
          onNavigate={resolvedNavigateFile}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
