import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppstoreOutlined,
  BgColorsOutlined,
  CodeOutlined,
  DiffOutlined,
  DownloadOutlined,
  EyeOutlined,
  FileSearchOutlined,
  FileTextOutlined,
  FolderOutlined,
  ForkOutlined,
  InboxOutlined,
  MenuFoldOutlined,
  MessageOutlined,
  PlusOutlined,
  SearchOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { PlatformContext } from '../../context/PlatformContext';
import type { HostSearchFileEntry } from '../../context/PlatformContext';
import { useAcpContext } from '../../context/AcpContext';
import { useHotkeysContext } from '../../context/HotkeysContext';
import { useSettings } from '../../context/SettingsContext';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useSessions } from '../../hooks/useSessions';
import { useWorkspaces } from '../../hooks/useWorkspaces';
import { useFileViewer } from '../../hooks/useFileViewer';
import {
  QUICK_CHAT_DRAFT_ID,
  isQuickChatSessionId,
  isQuickChatWorkspace,
  prepareQuickChatSession,
  quickChatStore,
  resolveQuickChatAgentId,
} from '../../hooks/useQuickChat';
import { sessionPrefsStore } from '../../hooks/useSessionPrefs';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { showToast } from '../../hooks/useToast';
import { isDraftSessionId } from '../../utils/draftSessions';
import { exportFullSessionToMarkdown } from '../../utils/exportSession';
import { useI18n } from '../../i18n';
import styles from './global-palette.module.scss';

export interface GlobalCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigateView: (view: 'new-session' | 'skills' | 'settings' | 'sessions') => void;
}

interface PaletteItem {
  id: string;
  section: string;
  label: string;
  sublabel?: string;
  icon: React.ReactNode;
  run: () => void;
}

export function GlobalCommandPalette({
  open,
  onClose,
  onNavigateView,
}: GlobalCommandPaletteProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const { getClient } = useAcpContext();
  const { format, getShortcut } = useHotkeysContext();
  const { theme, setTheme } = useSettings();
  const { sessions, activeSessionId, selectSession, forkSession, setActiveSession } = useSessions();
  const { activeWorkspaceCwd, workspaces } = useWorkspaces();
  const { openFile } = useFileViewer();
  const customTitles = sessionPrefsStore((s) => s.titles);
  const quickChatCwd = quickChatStore((s) => s.cwd);
  const quickChatSegments = quickChatStore((s) => s.segments);
  const activeIsQuickChat = isQuickChatSessionId(activeSessionId, quickChatSegments);
  const workDetailsMode = workbenchUiStore((s) => s.workDetailsMode);
  const supportsFork = useAcpStore((s) => {
    if (!activeSessionId) return false;
    for (const ws of s.workspaces.values()) {
      const meta = ws.sessions.get(activeSessionId);
      if (meta) {
        return !!s.agents.get(meta.agentId)?.capabilities?.sessionCapabilities?.fork;
      }
    }
    return false;
  });

  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [fileResults, setFileResults] = useState<HostSearchFileEntry[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const searchCwd = activeWorkspaceCwd ?? workspaces[0]?.cwd ?? null;
  const searchFilesFn = platform?.fs?.searchFiles;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    setFileResults([]);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  useEffect(() => {
    if (!open || !searchCwd || !searchFilesFn || !query.trim()) {
      setFileResults([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchFilesFn(searchCwd, query.trim(), 12)
        .then((entries) => {
          if (!cancelled) setFileResults(entries.filter((e) => e.kind === 'file'));
        })
        .catch(() => {
          if (!cancelled) setFileResults([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, searchCwd, searchFilesFn, query]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const actions: PaletteItem[] = [
      ...(quickChatCwd
        ? [
            {
              id: 'act-quick-chat',
              section: isZh ? '快捷操作' : 'Actions',
              label: isZh ? '打开临时会话' : 'Open Quick Chat',
              icon: <MessageOutlined />,
              run: () => {
                const agentId = resolveQuickChatAgentId();
                if (!agentId) return;
                const targetId = prepareQuickChatSession(quickChatCwd, quickChatSegments, agentId);
                if (targetId === QUICK_CHAT_DRAFT_ID) {
                  setActiveSession(QUICK_CHAT_DRAFT_ID);
                } else {
                  void selectSession(targetId);
                }
                onNavigateView('sessions');
              },
            },
          ]
        : []),
      {
        id: 'act-new',
        section: isZh ? '快捷操作' : 'Actions',
        label: isZh ? '新建会话' : 'New Session',
        sublabel: format(getShortcut('new-session', 'Mod+1')),
        icon: <PlusOutlined />,
        run: () => onNavigateView('new-session'),
      },
      ...(activeSessionId
        ? [
            {
              id: 'act-search-chat',
              section: isZh ? '快捷操作' : 'Actions',
              label: isZh ? '在当前对话内搜索' : 'Search inside current chat',
              icon: <SearchOutlined />,
              run: () => {
                onNavigateView('sessions');
                workbenchUiStore.getState().requestChatSearch(activeSessionId);
              },
            },
            ...(supportsFork && !activeIsQuickChat && !isDraftSessionId(activeSessionId)
              ? [
                  {
                    id: 'act-fork',
                    section: isZh ? '快捷操作' : 'Actions',
                    label: isZh ? '分叉当前会话' : 'Fork current session',
                    icon: <ForkOutlined />,
                    run: () => {
                      void forkSession(activeSessionId)
                        .then((newId) => {
                          setActiveSession(newId);
                          onNavigateView('sessions');
                          showToast({
                            kind: 'success',
                            message: isZh ? '已分叉为新会话' : 'Forked session',
                          });
                        })
                        .catch(console.error);
                    },
                  },
                ]
              : []),
            {
              id: 'act-export',
              section: isZh ? '快捷操作' : 'Actions',
              label: isZh ? '导出当前会话为 Markdown' : 'Export session as Markdown',
              icon: <DownloadOutlined />,
              run: () => {
                const meta = sessions.find((s) => s.id === activeSessionId);
                void exportFullSessionToMarkdown(activeSessionId, {
                  title: activeIsQuickChat
                    ? isZh
                      ? '临时会话'
                      : 'Quick Chat'
                    : customTitles[activeSessionId] || meta?.title,
                  cwd: meta?.cwd,
                  agentId: meta?.agentId,
                  getClient,
                })
                  .then((ok) => {
                    showToast(
                      ok
                        ? { kind: 'success', message: isZh ? '已导出 Markdown' : 'Exported Markdown' }
                        : { kind: 'warning', message: isZh ? '会话暂无可导出的消息' : 'No messages to export' },
                    );
                  })
                  .catch(() => {
                    showToast({
                      kind: 'error',
                      message: isZh ? '加载会话历史失败，无法导出' : 'Failed to load session history for export',
                    });
                  });
              },
            },
          ]
        : []),
      ...(platform?.webTerminal
        ? [
            {
              id: 'act-terminal',
              section: isZh ? '快捷操作' : 'Actions',
              label: isZh ? '切换内嵌终端' : 'Toggle Terminal',
              sublabel: format(getShortcut('toggle-terminal', 'Ctrl+`')),
              icon: <CodeOutlined />,
              run: () => {
                onNavigateView('sessions');
                workbenchUiStore.getState().toggleTerminal();
              },
            },
          ]
        : []),
      ...(platform?.git
        ? [
            {
              id: 'act-changes',
              section: isZh ? '快捷操作' : 'Actions',
              label: isZh ? '打开 Git 改动面板' : 'Open Git Changes panel',
              icon: <DiffOutlined />,
              run: () => {
                onNavigateView('sessions');
                workbenchUiStore.getState().openRightPanel('changes');
              },
            },
          ]
        : []),
      ...(platform?.fs
        ? [
            {
              id: 'act-files',
              section: isZh ? '快捷操作' : 'Actions',
              label: isZh ? '打开文件树面板' : 'Open Files panel',
              icon: <FolderOutlined />,
              run: () => {
                onNavigateView('sessions');
                workbenchUiStore.getState().openRightPanel('files');
              },
            },
            ...(platform.fs.searchContent
              ? [
                  {
                    id: 'act-workspace-search',
                    section: isZh ? '快捷操作' : 'Actions',
                    label: isZh ? '全局代码内容搜索' : 'Search in workspace files',
                    sublabel: format(getShortcut('search-workspace', 'Mod+Shift+F')),
                    icon: <FileSearchOutlined />,
                    run: () => {
                      onNavigateView('sessions');
                      workbenchUiStore.getState().openRightPanel('search');
                    },
                  },
                ]
              : []),
          ]
        : []),
      ...(platform?.sessionInspector?.getArtifacts
        ? [
            {
              id: 'act-artifacts',
              section: isZh ? '快捷操作' : 'Actions',
              label: isZh ? '打开产物与改动文件面板' : 'Open Artifacts panel',
              icon: <InboxOutlined />,
              run: () => {
                onNavigateView('sessions');
                workbenchUiStore.getState().openRightPanel('artifacts');
              },
            },
          ]
        : []),
      {
        id: 'act-toggle-sidebar',
        section: isZh ? '快捷操作' : 'Actions',
        label: isZh ? '折叠 / 展开左侧栏' : 'Toggle Left Sidebar',
        sublabel: format(getShortcut('toggle-sidebar', 'Mod+B')),
        icon: <MenuFoldOutlined />,
        run: () => workbenchUiStore.getState().toggleSidebarCollapsed(),
      },
      {
        id: 'act-work-details',
        section: isZh ? '快捷操作' : 'Actions',
        label: isZh
          ? `切换过程详情粒度（当前：${workDetailsMode}）`
          : `Cycle Work Details Mode (${workDetailsMode})`,
        icon: <EyeOutlined />,
        run: () => {
          const next = workbenchUiStore.getState().cycleWorkDetailsMode();
          showToast({
            kind: 'info',
            message: isZh ? `过程详情粒度：${next}` : `Work details: ${next}`,
          });
        },
      },
      {
        id: 'act-skills',
        section: isZh ? '快捷操作' : 'Actions',
        label: isZh ? '查看 Skills' : 'Open Skills',
        sublabel: format(getShortcut('skills', 'Mod+2')),
        icon: <AppstoreOutlined />,
        run: () => onNavigateView('skills'),
      },
      {
        id: 'act-settings',
        section: isZh ? '快捷操作' : 'Actions',
        label: isZh ? '打开设置' : 'Open Settings',
        sublabel: format(getShortcut('settings', 'Mod+,')),
        icon: <SettingOutlined />,
        run: () => onNavigateView('settings'),
      },
      {
        id: 'act-theme',
        section: isZh ? '快捷操作' : 'Actions',
        label:
          theme === 'dark'
            ? isZh ? '切换到浅色主题' : 'Switch to Light Theme'
            : isZh ? '切换到深色主题' : 'Switch to Dark Theme',
        icon: <BgColorsOutlined />,
        run: () => setTheme(theme === 'dark' ? 'light' : 'dark'),
      },
    ];

    const filteredActions = q
      ? actions.filter(
          (a) =>
            a.label.toLowerCase().includes(q) ||
            (a.sublabel?.toLowerCase().includes(q) ?? false),
        )
      : actions;

    const sessionItems: PaletteItem[] = sessions
      .filter((s) => {
        if (isQuickChatSessionId(s.id, quickChatSegments) || isQuickChatWorkspace(s.cwd, quickChatCwd)) {
          return false;
        }
        if (!q) return true;
        const title = (customTitles[s.id] || s.title || '').toLowerCase();
        return title.includes(q) || s.cwd.toLowerCase().includes(q) || s.id.toLowerCase().includes(q);
      })
      .slice(0, 12)
      .map((s) => ({
        id: `sess-${s.id}`,
        section: isZh ? '会话' : 'Sessions',
        label: customTitles[s.id] || s.title || s.id.slice(0, 8),
        sublabel: s.cwd,
        icon: <MessageOutlined />,
        run: () => {
          void selectSession(s.id);
          onNavigateView('sessions');
        },
      }));

    const fileItems: PaletteItem[] = fileResults.map((f) => ({
      id: `file-${f.path}`,
      section: isZh ? '工作区文件' : 'Workspace Files',
      label: f.name,
      sublabel: f.relPath,
      icon: <FileTextOutlined />,
      run: () => {
        openFile(f.path);
        onNavigateView('sessions');
      },
    }));

    return [...filteredActions, ...sessionItems, ...fileItems];
  }, [
    query,
    isZh,
    activeSessionId,
    platform?.webTerminal,
    platform?.git,
    platform?.fs,
    platform?.sessionInspector?.getArtifacts,
    supportsFork,
    activeIsQuickChat,
    workDetailsMode,
    theme,
    setTheme,
    sessions,
    customTitles,
    quickChatCwd,
    quickChatSegments,
    fileResults,
    onNavigateView,
    forkSession,
    setActiveSession,
    selectSession,
    openFile,
    getClient,
    format,
    getShortcut,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, open, items.length]);

  const execute = useCallback(
    (item: PaletteItem | undefined) => {
      if (!item) return;
      onClose();
      item.run();
    },
    [onClose],
  );

  if (!open) return null;

  return (
    <div className={styles.acpGlobalPaletteOverlay} onClick={onClose} role="presentation">
      <div
        className={styles.acpGlobalPalette}
        role="dialog"
        aria-modal="true"
        aria-label={isZh ? '全局命令面板' : 'Command Palette'}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.acpGlobalPaletteInputRow}>
          <SearchOutlined className={styles.acpGlobalPaletteSearchIcon} />
          <input
            ref={inputRef}
            type="text"
            className={styles.acpGlobalPaletteInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isZh
                ? '搜索命令、会话或工作区文件… (Esc 关闭)'
                : 'Search commands, sessions, or files… (Esc to close)'
            }
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIndex((i) => Math.min(i + 1, Math.max(0, items.length - 1)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execute(items[activeIndex]);
              }
            }}
          />
          <kbd className={styles.acpGlobalPaletteKbd}>
            {format(getShortcut('command-palette', 'Mod+K'))}
          </kbd>
        </div>

        <div ref={listRef} className={styles.acpGlobalPaletteList} role="listbox">
          {items.length === 0 ? (
            <div className={styles.acpGlobalPaletteEmpty}>
              {isZh ? '未找到匹配项' : 'No matching items'}
            </div>
          ) : (
            items.map((item, idx) => {
              const showSection = idx === 0 || items[idx - 1].section !== item.section;
              return (
                <React.Fragment key={item.id}>
                  {showSection && (
                    <div className={styles.acpGlobalPaletteSection}>{item.section}</div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    className={`${styles.acpGlobalPaletteItem}${
                      idx === activeIndex ? ` ${styles.acpGlobalPaletteItemActive}` : ''
                    }`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => execute(item)}
                  >
                    <span className={styles.acpGlobalPaletteIcon}>{item.icon}</span>
                    <span className={styles.acpGlobalPaletteLabel}>{item.label}</span>
                    {item.sublabel && (
                      <span className={styles.acpGlobalPaletteSub}>{item.sublabel}</span>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
