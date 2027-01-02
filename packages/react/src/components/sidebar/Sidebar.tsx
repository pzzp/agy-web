import React, { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import {
  CompassOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SyncOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { useStore } from 'zustand/react';
import { SessionList } from '../session-list';
import { ManagedTaskList } from '../dispatcher';
import { acpStore, sessionStore } from '@acp-components/core';
import type { SessionMeta } from '@acp-components/core';
import { SettingsMenu } from '../settings-menu/SettingsMenu';
import { QuotaBattery } from '../status-bar/QuotaBattery';
import { AcpContext } from '../../context/AcpContext';
import { usePlatform } from '../../context/PlatformContext';
import { useAllAgentStatuses } from '../../hooks/useConnectionStatus';
import { useSessions } from '../../hooks/useSessions';
import {
  QUICK_CHAT_DRAFT_ID,
  getQuickChatActiveSegment,
  isQuickChatSessionId,
  prepareQuickChatSession,
  quickChatStore,
  resolveQuickChatAgentId,
} from '../../hooks/useQuickChat';
import {
  DISPATCHER_DRAFT_ID,
  dispatcherStore,
  getDispatcherActiveSegment,
  isDispatcherSessionId,
  prepareDispatcherSession,
  resolveDispatcherAgentId,
} from '../../hooks/useDispatcher';
import { sessionActivityStore } from '../../hooks/useSessionActivity';
import { sessionUnreadStore } from '../../hooks/useSessionUnread';
import { showToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n';
import { SESSION_DRAG_MIME } from '../../constants';
import styles from './sidebar.module.scss';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** View id used by the sidebar nav. The built-in ids live in <WorkbenchShell>. */
export type SidebarViewId = string;

export interface SidebarNavItem {
  /** Stable unique id (must not collide with the built-ins) */
  id: SidebarViewId;
  /** Button label text */
  label: string;
  /** Optional leading icon */
  icon?: React.ReactNode;
  /** Disable the nav button (still visible, not activatable) */
  disabled?: boolean;
}

export interface SidebarProps {
  /** Extra class on the root */
  className?: string;
  /** Active view — marks the matching nav button as pressed. Required. */
  activeView: SidebarViewId;
  /** Called when a nav button is clicked. Required. */
  onActiveViewChange: (view: SidebarViewId) => void;
  /** Nav items to render, in order. The sidebar renders exactly these. */
  navItems?: SidebarNavItem[];
  /**
   * Called when a session in the sidebar's SessionList is clicked (whether or
   * not it is already active). Lets the host flip its main view back to the
   * session even when the clicked session is the current one.
   */
  onSelectSession?: (session: SessionMeta) => void;
  /**
   * Called when the footer's SettingsMenu "Open settings" item is clicked.
   */
  onOpenSettings?: () => void;
  /** Collapse into a compact 52px desktop icon rail */
  collapsed?: boolean;
  /** Toggle collapsed state */
  onToggleCollapse?: () => void;
}

// ---------------------------------------------------------------------------
// NavButton — full-width icon + text (or icon-only when collapsed)
// ---------------------------------------------------------------------------
function NavButton({
  icon,
  label,
  active,
  disabled,
  collapsed,
  onClick,
}: {
  icon?: React.ReactNode;
  label: string;
  active: boolean;
  disabled?: boolean;
  collapsed?: boolean;
  onClick: () => void;
}) {
  const cls = [
    styles.acpSidebarNavBtn,
    active ? styles.acpSidebarNavBtnActive : '',
    disabled ? styles.acpSidebarNavBtnDisabled : '',
    collapsed ? styles.acpSidebarNavBtnCollapsed : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      className={cls}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      aria-label={label}
      title={label}
    >
      {icon && (
        <span className={styles.acpSidebarNavBtnIcon} aria-hidden="true">
          {icon}
        </span>
      )}
      {!collapsed && <span className={styles.acpSidebarNavBtnLabel}>{label}</span>}
    </button>
  );
}

// ---------------------------------------------------------------------------
// ConnectionPill — inline agent connection badge + click-to-reconnect
// ---------------------------------------------------------------------------
function ConnectionPill({ collapsed }: { collapsed?: boolean }) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const acpCtx = useContext(AcpContext);
  const { agents, overallStatus } = useAllAgentStatuses();
  const [reconnecting, setReconnecting] = useState(false);

  const disconnectedAgents = agents.filter(
    (a) => a.status === 'disconnected' || a.status === 'error',
  );
  const isDisconnected = agents.length > 0 && disconnectedAgents.length > 0;
  const isConnecting =
    reconnecting || overallStatus === 'connecting' || agents.some((a) => a.status === 'connecting');

  const handleReconnect = useCallback(async () => {
    if (!acpCtx?.reconnectAgent || reconnecting) return;
    const reconnectFn = acpCtx.reconnectAgent;
    const targets = disconnectedAgents;
    if (targets.length === 0) return;
    setReconnecting(true);
    try {
      const results = await Promise.allSettled(targets.map((a) => reconnectFn(a.id)));
      const anyRejected = results.some((r) => r.status === 'rejected');
      const liveAgents = acpStore.getState().agents;
      const stillDown = targets.some((a) => {
        const cur = liveAgents.get(a.id);
        return !cur || cur.status === 'disconnected' || cur.status === 'error';
      });
      if (anyRejected || stillDown) {
        showToast({
          kind: 'error',
          message: isZh ? '重连失败，请重试' : 'Reconnect failed',
        });
      } else {
        showToast({
          kind: 'success',
          message: isZh ? '已重新连接 Agent' : 'Reconnected to agent',
        });
      }
    } catch {
      showToast({
        kind: 'error',
        message: isZh ? '重连失败，请重试' : 'Reconnect failed',
      });
    } finally {
      setReconnecting(false);
    }
  }, [acpCtx, reconnecting, disconnectedAgents, isZh]);

  if (agents.length === 0) return null;

  const statusText = isConnecting
    ? isZh ? '连接中…' : 'Connecting…'
    : isDisconnected
      ? isZh ? '已断开 · 重连' : 'Disconnected · Retry'
      : agents.length === 1
        ? agents[0].name
        : isZh ? `${agents.length} 已连接` : `${agents.length} connected`;

  const dotCls = isConnecting
    ? styles.acpSidebarConnDotConnecting
    : isDisconnected
      ? styles.acpSidebarConnDotDisconnected
      : styles.acpSidebarConnDotConnected;

  if (collapsed) {
    return (
      <button
        type="button"
        className={`${styles.acpSidebarConnDotBtn}${isDisconnected ? ` ${styles.acpSidebarConnPillAlert}` : ''}`}
        onClick={isDisconnected ? () => void handleReconnect() : undefined}
        disabled={!isDisconnected || isConnecting}
        title={statusText}
        aria-label={statusText}
      >
        <span className={`${styles.acpSidebarConnDot} ${dotCls}`} />
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`${styles.acpSidebarConnPill}${
        isDisconnected ? ` ${styles.acpSidebarConnPillAlert}` : ''
      }`}
      onClick={() => {
        if (isDisconnected && !isConnecting) void handleReconnect();
      }}
      disabled={!isDisconnected || isConnecting}
      title={
        isDisconnected
          ? isZh ? '点击重新连接 Agent' : 'Click to reconnect agent'
          : isZh ? `${statusText}（连接正常）` : `${statusText} (connected)`
      }
    >
      <span className={`${styles.acpSidebarConnDot} ${dotCls}`} />
      <span className={styles.acpSidebarConnLabel}>{statusText}</span>
      {isConnecting ? (
        <SyncOutlined spin className={styles.acpSidebarConnActionIcon} />
      ) : isDisconnected ? (
        <ReloadOutlined className={styles.acpSidebarConnActionIcon} />
      ) : null}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------
export function Sidebar({
  className,
  activeView,
  onActiveViewChange,
  navItems = [],
  onSelectSession,
  onOpenSettings,
  collapsed = false,
  onToggleCollapse,
}: SidebarProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = usePlatform();
  const { activeSessionId, selectSession } = useSessions();
  const quickChatCwd = quickChatStore((s) => s.cwd);
  const quickChatSegments = quickChatStore((s) => s.segments);
  const hasQuickChat = Boolean(platform.quickChat || quickChatCwd);

  const dispatcherCwd = dispatcherStore((s) => s.cwd);
  const dispatcherSegments = dispatcherStore((s) => s.segments);
  const managedTasks = dispatcherStore((s) => s.tasks);
  const sidebarTab = dispatcherStore((s) => s.sidebarTab);
  const setSidebarTab = dispatcherStore((s) => s.setSidebarTab);
  const hasDispatcher = Boolean(platform.dispatcher || dispatcherCwd);

  useEffect(() => {
    if (!platform.quickChat) return;
    void quickChatStore.getState().hydrateFromServer(platform.quickChat);
  }, [platform.quickChat]);

  const quickChatActiveSeg = useMemo(
    () => getQuickChatActiveSegment(quickChatSegments),
    [quickChatSegments],
  );
  const dispatcherActiveSeg = useMemo(
    () => getDispatcherActiveSegment(dispatcherSegments),
    [dispatcherSegments],
  );
  const activeSegId = quickChatActiveSeg?.sessionId ?? null;
  const activeDispatcherSegId = dispatcherActiveSeg?.sessionId ?? null;
  const isAnyNavItemActive = navItems.some((item) => item.id === activeView);
  const isQuickChatActive =
    !isAnyNavItemActive && isQuickChatSessionId(activeSessionId, quickChatSegments);
  const isDispatcherActive =
    !isAnyNavItemActive && isDispatcherSessionId(activeSessionId, dispatcherSegments);
  const isQuickChatStreaming = useStore(sessionStore, (s) =>
    activeSegId ? Boolean(s.sessions.get(activeSegId)?.isStreaming) : false,
  );
  const isDispatcherStreaming = useStore(sessionStore, (s) =>
    activeDispatcherSegId ? Boolean(s.sessions.get(activeDispatcherSegId)?.isStreaming) : false,
  );
  const quickChatHostActivity = sessionActivityStore((s) =>
    activeSegId ? s.bySession[activeSegId] : undefined,
  );
  const dispatcherHostActivity = sessionActivityStore((s) =>
    activeDispatcherSegId ? s.bySession[activeDispatcherSegId] : undefined,
  );
  const isQuickChatRunning = Boolean(
    isQuickChatStreaming ||
      quickChatHostActivity?.activePrompt ||
      (quickChatHostActivity?.runningTasks ?? 0) > 0 ||
      (quickChatHostActivity?.runningSubagents ?? 0) > 0,
  );
  const isDispatcherRunning = Boolean(
    isDispatcherStreaming ||
      dispatcherHostActivity?.activePrompt ||
      (dispatcherHostActivity?.runningTasks ?? 0) > 0 ||
      (dispatcherHostActivity?.runningSubagents ?? 0) > 0,
  );
  const isQuickChatUnread = sessionUnreadStore((s) =>
    Boolean(activeSegId && !isQuickChatActive && s.unreadIds.has(activeSegId)),
  );
  const stagedTaskCount = useMemo(
    () => managedTasks.filter((task) => task.status === 'staged').length,
    [managedTasks],
  );
  const openTaskCount = useMemo(
    () => managedTasks.filter((task) => task.status !== 'archived').length,
    [managedTasks],
  );

  const handleOpenQuickChat = useCallback(async () => {
    let cwd = quickChatStore.getState().cwd;
    let segs = quickChatStore.getState().segments;
    if (platform.quickChat) {
      const loaded = await quickChatStore.getState().hydrateFromServer(platform.quickChat);
      if (loaded) {
        cwd = loaded.cwd;
        segs = loaded.segments;
      }
    }
    if (!cwd) {
      showToast({
        kind: 'error',
        message: isZh ? '临时会话尚未就绪，请稍后重试' : 'Quick Chat is not ready yet',
      });
      return;
    }
    const agentId = resolveQuickChatAgentId();
    if (!agentId) {
      showToast({
        kind: 'warning',
        message: isZh ? '暂无可用的 Agent 连接' : 'No agent available',
      });
      return;
    }
    const targetId = prepareQuickChatSession(cwd, segs, agentId);
    const meta = acpStore.getState().workspaces.get(cwd)?.sessions.get(targetId);
    if (targetId === QUICK_CHAT_DRAFT_ID) {
      acpStore.getState().setActiveSession(QUICK_CHAT_DRAFT_ID);
    } else {
      void selectSession(targetId);
    }
    if (meta) {
      onSelectSession?.(meta);
    }
  }, [platform.quickChat, isZh, selectSession, onSelectSession]);

  const handleOpenDispatcher = useCallback(async () => {
    let cwd = dispatcherStore.getState().cwd;
    let segs = dispatcherStore.getState().segments;
    if (platform.dispatcher) {
      const loaded = await dispatcherStore.getState().hydrateFromServer(platform.dispatcher);
      if (loaded) {
        cwd = loaded.cwd;
        segs = loaded.segments;
      }
    }
    if (!cwd) {
      showToast({
        kind: 'error',
        message: isZh ? '总控台尚未就绪，请稍后重试' : 'Dispatcher is not ready yet',
      });
      return;
    }
    const agentId = resolveDispatcherAgentId();
    if (!agentId) {
      showToast({
        kind: 'warning',
        message: isZh ? '暂无可用的 Agent 连接' : 'No agent available',
      });
      return;
    }
    const targetId = prepareDispatcherSession(cwd, segs, agentId);
    const meta = acpStore.getState().workspaces.get(cwd)?.sessions.get(targetId);
    if (targetId === DISPATCHER_DRAFT_ID) {
      acpStore.getState().setActiveSession(DISPATCHER_DRAFT_ID);
    } else {
      void selectSession(targetId);
    }
    if (meta) {
      onSelectSession?.(meta);
    }
  }, [platform.dispatcher, isZh, selectSession, onSelectSession]);

  const handleQuickChatDragStart = useCallback(
    (e: React.DragEvent) => {
      if (!quickChatCwd) return;
      const agentId = resolveQuickChatAgentId();
      if (!agentId) return;
      const targetId = prepareQuickChatSession(quickChatCwd, quickChatSegments, agentId);
      e.dataTransfer.setData(SESSION_DRAG_MIME, targetId);
      e.dataTransfer.effectAllowed = 'copyMove';
    },
    [quickChatCwd, quickChatSegments],
  );

  const quickChatLabel = isZh ? '临时会话' : 'Quick Chat';
  const quickChatTitle = isZh
    ? '临时会话：独立于工作区，可随时清除远程上下文并保留历史'
    : 'Quick Chat: outside workspaces, clear context anytime while keeping history';
  const dispatcherLabel = isZh ? '总控台' : 'Dispatcher';
  const dispatcherTitle = isZh
    ? '总控台：描述项目路径、Git 链接与需求，由调度 Agent 自动准备工作区并发起预确认任务，也可查询与管理所有会话'
    : 'Dispatcher Console: prepare workspaces, stage tasks, and search/manage sessions';

  if (collapsed) {
    return (
      <div className={`${styles.acpSidebar} ${styles.acpSidebarCollapsed}${className ? ` ${className}` : ''}`}>
        <div className={styles.acpSidebarRailTop}>
          {onToggleCollapse && (
            <button
              type="button"
              className={styles.acpSidebarIconBtn}
              onClick={onToggleCollapse}
              aria-label={isZh ? '展开侧边栏 (Ctrl+B)' : 'Expand sidebar (Ctrl+B)'}
              title={isZh ? '展开侧边栏 (Ctrl+B)' : 'Expand sidebar (Ctrl+B)'}
            >
              <MenuUnfoldOutlined />
            </button>
          )}
        </div>
        <nav
          className={styles.acpSidebarRailNav}
          role="tablist"
          aria-label={t('sidebar.navAriaLabel')}
        >
          {navItems.map((item) => (
            <NavButton
              key={item.id}
              icon={item.icon}
              label={item.label}
              active={activeView === item.id}
              disabled={item.disabled}
              collapsed
              onClick={() => !item.disabled && onActiveViewChange(item.id)}
            />
          ))}
          {hasQuickChat && (
            <button
              type="button"
              className={`${styles.acpSidebarNavBtn} ${styles.acpSidebarNavBtnCollapsed}${
                isQuickChatActive ? ` ${styles.acpSidebarNavBtnActive}` : ''
              }`}
              aria-current={isQuickChatActive ? 'page' : undefined}
              aria-label={quickChatLabel}
              title={quickChatTitle}
              draggable={Boolean(quickChatCwd)}
              onDragStart={handleQuickChatDragStart}
              onClick={() => void handleOpenQuickChat()}
            >
              <span
                className={`${styles.acpSidebarNavBtnIcon}${
                  isQuickChatRunning ? ` ${styles.acpSidebarQuickChatIconRunning}` : ''
                }`}
                aria-hidden="true"
              >
                {isQuickChatRunning ? (
                  <span className={styles.acpSidebarQuickChatSpinner} />
                ) : (
                  <ThunderboltOutlined />
                )}
              </span>
              {isQuickChatUnread && (
                <span className={styles.acpSidebarQuickChatRailDot} aria-hidden="true" />
              )}
            </button>
          )}
          {hasDispatcher && (
            <button
              type="button"
              className={`${styles.acpSidebarNavBtn} ${styles.acpSidebarNavBtnCollapsed}${
                isDispatcherActive ? ` ${styles.acpSidebarNavBtnActive}` : ''
              }`}
              aria-current={isDispatcherActive ? 'page' : undefined}
              aria-label={dispatcherLabel}
              title={dispatcherTitle}
              onClick={() => void handleOpenDispatcher()}
            >
              <span
                className={`${styles.acpSidebarNavBtnIcon}${
                  isDispatcherRunning ? ` ${styles.acpSidebarQuickChatIconRunning}` : ''
                }`}
                aria-hidden="true"
              >
                {isDispatcherRunning ? (
                  <span className={styles.acpSidebarQuickChatSpinner} />
                ) : (
                  <CompassOutlined />
                )}
              </span>
              {stagedTaskCount > 0 && (
                <span className={styles.acpSidebarQuickChatRailDot} aria-hidden="true" />
              )}
            </button>
          )}
        </nav>
        <div className={styles.acpSidebarRailSpacer} />
        <div className={`${styles.acpSidebarFooter} ${styles.acpSidebarFooterCollapsed}`}>
          <QuotaBattery collapsed />
          <ConnectionPill collapsed />
          <SettingsMenu onOpenSettings={onOpenSettings} />
        </div>
      </div>
    );
  }

  return (
    <div className={`${styles.acpSidebar}${className ? ` ${className}` : ''}`}>
      {(navItems.length > 0 || hasQuickChat || hasDispatcher || onToggleCollapse) && (
        <div className={styles.acpSidebarTopBar}>
          <nav
            className={styles.acpSidebarNav}
            role="tablist"
            aria-label={t('sidebar.navAriaLabel')}
          >
            {navItems.map((item, idx) =>
              idx === 0 && onToggleCollapse ? (
                <div key={item.id} className={styles.acpSidebarTopRow}>
                  <NavButton
                    icon={item.icon}
                    label={item.label}
                    active={activeView === item.id}
                    disabled={item.disabled}
                    onClick={() => !item.disabled && onActiveViewChange(item.id)}
                  />
                  <button
                    type="button"
                    className={styles.acpSidebarCollapseBtn}
                    onClick={onToggleCollapse}
                    aria-label={isZh ? '折叠侧边栏 (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
                    title={isZh ? '折叠侧边栏 (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
                  >
                    <MenuFoldOutlined />
                  </button>
                </div>
              ) : (
                <NavButton
                  key={item.id}
                  icon={item.icon}
                  label={item.label}
                  active={activeView === item.id}
                  disabled={item.disabled}
                  onClick={() => !item.disabled && onActiveViewChange(item.id)}
                />
              ),
            )}
            {hasQuickChat && (
              <div className={styles.acpSidebarTopRow}>
                <button
                  type="button"
                  className={`${styles.acpSidebarNavBtn}${
                    isQuickChatActive ? ` ${styles.acpSidebarNavBtnActive}` : ''
                  }`}
                  aria-current={isQuickChatActive ? 'page' : undefined}
                  draggable={Boolean(quickChatCwd)}
                  onDragStart={handleQuickChatDragStart}
                  onClick={() => void handleOpenQuickChat()}
                  title={quickChatTitle}
                >
                  <span
                    className={`${styles.acpSidebarNavBtnIcon}${
                      isQuickChatRunning ? ` ${styles.acpSidebarQuickChatIconRunning}` : ''
                    }`}
                    aria-hidden="true"
                  >
                    {isQuickChatRunning ? (
                      <span className={styles.acpSidebarQuickChatSpinner} />
                    ) : (
                      <ThunderboltOutlined />
                    )}
                  </span>
                  <span className={styles.acpSidebarNavBtnLabel}>{quickChatLabel}</span>
                  {isQuickChatRunning ? (
                    <span className={styles.acpSidebarQuickChatStatus}>
                      {isZh ? '运行中' : 'Running'}
                    </span>
                  ) : isQuickChatUnread ? (
                    <span
                      className={styles.acpSidebarQuickChatUnread}
                      aria-label={isZh ? '有新回复' : 'Unread reply'}
                    />
                  ) : null}
                </button>
                {navItems.length === 0 && onToggleCollapse && (
                  <button
                    type="button"
                    className={styles.acpSidebarCollapseBtn}
                    onClick={onToggleCollapse}
                    aria-label={isZh ? '折叠侧边栏 (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
                    title={isZh ? '折叠侧边栏 (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
                  >
                    <MenuFoldOutlined />
                  </button>
                )}
              </div>
            )}
            {hasDispatcher && (
              <div className={styles.acpSidebarTopRow}>
                <button
                  type="button"
                  className={`${styles.acpSidebarNavBtn}${
                    isDispatcherActive ? ` ${styles.acpSidebarNavBtnActive}` : ''
                  }`}
                  aria-current={isDispatcherActive ? 'page' : undefined}
                  onClick={() => void handleOpenDispatcher()}
                  title={dispatcherTitle}
                  data-dispatcher-nav="true"
                >
                  <span
                    className={`${styles.acpSidebarNavBtnIcon}${
                      isDispatcherRunning ? ` ${styles.acpSidebarQuickChatIconRunning}` : ''
                    }`}
                    aria-hidden="true"
                  >
                    {isDispatcherRunning ? (
                      <span className={styles.acpSidebarQuickChatSpinner} />
                    ) : (
                      <CompassOutlined />
                    )}
                  </span>
                  <span className={styles.acpSidebarNavBtnLabel}>{dispatcherLabel}</span>
                  {isDispatcherRunning ? (
                    <span className={styles.acpSidebarQuickChatStatus}>
                      {isZh ? '调度中' : 'Running'}
                    </span>
                  ) : stagedTaskCount > 0 ? (
                    <span className={styles.acpSidebarDispatcherBadge}>
                      {stagedTaskCount} {isZh ? '待确认' : 'staged'}
                    </span>
                  ) : null}
                </button>
              </div>
            )}
          </nav>
          {navItems.length === 0 && !hasQuickChat && !hasDispatcher && onToggleCollapse && (
            <button
              type="button"
              className={styles.acpSidebarCollapseBtn}
              onClick={onToggleCollapse}
              aria-label={isZh ? '折叠侧边栏 (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
              title={isZh ? '折叠侧边栏 (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)'}
            >
              <MenuFoldOutlined />
            </button>
          )}
        </div>
      )}

      {hasDispatcher && (
        <div
          className={styles.acpSidebarColumnTabs}
          role="tablist"
          aria-label={isZh ? '会话栏切换' : 'Session column tabs'}
        >
          <button
            type="button"
            role="tab"
            aria-selected={sidebarTab === 'workspaces'}
            className={`${styles.acpSidebarColumnTab}${
              sidebarTab === 'workspaces' ? ` ${styles.acpSidebarColumnTabActive}` : ''
            }`}
            onClick={() => setSidebarTab('workspaces')}
          >
            <span>{isZh ? '工作区' : 'Workspaces'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarTab === 'tasks'}
            data-sidebar-tab-tasks="true"
            className={`${styles.acpSidebarColumnTab}${
              sidebarTab === 'tasks' ? ` ${styles.acpSidebarColumnTabActive}` : ''
            }`}
            onClick={() => setSidebarTab('tasks')}
          >
            <span>{isZh ? '托管任务' : 'Tasks'}</span>
            {openTaskCount > 0 && (
              <span
                className={`${styles.acpSidebarColumnTabCount}${
                  stagedTaskCount > 0 ? ` ${styles.acpSidebarColumnTabCountStaged}` : ''
                }`}
              >
                {openTaskCount}
              </span>
            )}
          </button>
        </div>
      )}

      <div className={styles.acpSidebarBody}>
        {hasDispatcher && sidebarTab === 'tasks' ? (
          <ManagedTaskList onSelectSession={onSelectSession} />
        ) : (
          <SessionList onSelectSession={onSelectSession} />
        )}
      </div>

      <div className={styles.acpSidebarFooter}>
        <SettingsMenu onOpenSettings={onOpenSettings} />
        <div className={styles.acpSidebarFooterRight}>
          <ConnectionPill />
          <QuotaBattery />
        </div>
      </div>
    </div>
  );
}
