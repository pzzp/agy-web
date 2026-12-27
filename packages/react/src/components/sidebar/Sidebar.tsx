import React, { useCallback, useContext, useState } from 'react';
import {
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  ReloadOutlined,
  SearchOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { SessionList } from '../session-list';
import { acpStore } from '@acp-components/core';
import type { SessionMeta } from '@acp-components/core';
import { SettingsMenu } from '../settings-menu/SettingsMenu';
import { QuotaBattery } from '../status-bar/QuotaBattery';
import { AcpContext } from '../../context/AcpContext';
import { useAllAgentStatuses } from '../../hooks/useConnectionStatus';
import { showToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n';
import styles from './sidebar.module.scss';

const IS_MAC = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent);
const MOD_KBD = IS_MAC ? '⌘K' : 'Ctrl+K';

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
  /** Open the global command palette (Ctrl+K) */
  onOpenCommandPalette?: () => void;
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
  onOpenCommandPalette,
}: SidebarProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;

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
          {onOpenCommandPalette && (
            <button
              type="button"
              className={`${styles.acpSidebarNavBtn} ${styles.acpSidebarNavBtnCollapsed}`}
              onClick={onOpenCommandPalette}
              aria-label={isZh ? '命令面板 (Ctrl+K)' : 'Command Palette (Ctrl+K)'}
              title={isZh ? '命令面板 (Ctrl+K)' : 'Command Palette (Ctrl+K)'}
            >
              <span className={styles.acpSidebarNavBtnIcon} aria-hidden="true">
                <SearchOutlined />
              </span>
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
      {(navItems.length > 0 || onToggleCollapse || onOpenCommandPalette) && (
        <div className={styles.acpSidebarTopBar}>
          <nav
            className={styles.acpSidebarNav}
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
                onClick={() =>
                  !item.disabled && onActiveViewChange(item.id)
                }
              />
            ))}
            {onOpenCommandPalette && (
              <button
                type="button"
                className={styles.acpSidebarNavBtn}
                onClick={onOpenCommandPalette}
                title={isZh ? '全局搜索与命令 (Ctrl+K)' : 'Command Palette (Ctrl+K)'}
              >
                <span className={styles.acpSidebarNavBtnIcon} aria-hidden="true">
                  <SearchOutlined />
                </span>
                <span className={styles.acpSidebarNavBtnLabel}>
                  {isZh ? '快捷命令' : 'Quick Open'}
                </span>
                <kbd className={styles.acpSidebarKbd}>{MOD_KBD}</kbd>
              </button>
            )}
          </nav>
          {onToggleCollapse && (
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

      <div className={styles.acpSidebarBody}>
        <SessionList onSelectSession={onSelectSession} />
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
