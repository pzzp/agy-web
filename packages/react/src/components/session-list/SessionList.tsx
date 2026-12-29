import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Fuse from 'fuse.js';
import {
  AppstoreOutlined,
  CloseOutlined,
  ColumnHeightOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  FileSearchOutlined,
  ForkOutlined,
  HolderOutlined,
  InboxOutlined,
  MessageOutlined,
  FolderOutlined,
  FolderOpenOutlined,
  MoreOutlined,
  PlusOutlined,
  PushpinFilled,
  PushpinOutlined,
  SearchOutlined,
  ThunderboltOutlined,
  UnorderedListOutlined,
  VerticalAlignMiddleOutlined,
} from '@ant-design/icons';
import { useStore } from 'zustand/react';
import { sessionStore, acpStore } from '@acp-components/core';
import { useSessions } from '../../hooks/useSessions';
import {
  QUICK_CHAT_DRAFT_ID,
  getQuickChatActiveSegment,
  isQuickChatSessionId,
  prepareQuickChatSession,
  quickChatStore,
  resolveQuickChatAgentId,
} from '../../hooks/useQuickChat';
import { useSessionPrefs } from '../../hooks/useSessionPrefs';
import { sessionActivityStore } from '../../hooks/useSessionActivity';
import { elicitationStore } from '../../hooks/useElicitation';
import { sessionUnreadStore } from '../../hooks/useSessionUnread';
import { showToast } from '../../hooks/useToast';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useWorkspaces } from '../../hooks/useWorkspaces';
import { usePlatform } from '../../context/PlatformContext';
import type { HostSessionSearchHit } from '../../context/PlatformContext';
import { useAcpContext } from '../../context/AcpContext';
import { useI18n } from '../../i18n';
import { Dropdown } from '../dropdown';
import { DirectoryPickerModal } from '../directory-picker/DirectoryPickerModal';
import type { SessionMeta, WorkspaceState } from '@acp-components/core';
import type { SessionId } from '@acp-components/core';
import { getAgentName } from '../../utils/agentName';
import { createDraftSession, discardDraftSession, isDraftSessionId } from '../../utils/draftSessions';
import { exportFullSessionToMarkdown } from '../../utils/exportSession';
import { readUiPref, writeUiPref } from '../../utils/uiPrefs';
import { SESSION_DRAG_MIME, SESSION_ORDER_DRAG_MIME, WORKSPACE_DRAG_MIME } from '../../constants';
import styles from './session-list.module.scss';

type ArchiveFilterMode = 'hide' | 'all' | 'only';
type GroupingMode = 'workspace' | 'flat';
type SessionZone = 'pinned' | 'normal';

const WORKSPACE_WATERMARK = 5;
const COLLAPSED_WORKSPACES_KEY = 'acp:ui:collapsed-workspaces';

function readCollapsedWorkspaces(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(COLLAPSED_WORKSPACES_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0));
  } catch {
    return new Set();
  }
}

function writeCollapsedWorkspaces(cwds: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    if (cwds.size === 0) {
      window.localStorage.removeItem(COLLAPSED_WORKSPACES_KEY);
    } else {
      window.localStorage.setItem(COLLAPSED_WORKSPACES_KEY, JSON.stringify(Array.from(cwds)));
    }
  } catch {
    // Ignore storage errors
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SessionStatusType = 'running' | 'needs-action' | null;

function getWorkspaceName(cwd: string): string {
  const normalized = cwd.replace(/[/\\]+$/, '');
  const parts = normalized.split(/[/\\]/);
  return parts[parts.length - 1] || cwd;
}

function compareSessions(
  a: SessionMeta,
  b: SessionMeta,
  pinnedOrderMap: Map<string, number>,
  orderMap: Map<string, number>,
): number {
  const pinA = pinnedOrderMap.get(a.id);
  const pinB = pinnedOrderMap.get(b.id);
  if (pinA !== undefined && pinB !== undefined) return pinA - pinB;
  if (pinA !== undefined) return -1;
  if (pinB !== undefined) return 1;

  // Keep unsent local draft sessions at the top of the Normal zone without writing to session-prefs.
  const draftA = isDraftSessionId(a.id);
  const draftB = isDraftSessionId(b.id);
  if (draftA !== draftB) return draftA ? -1 : 1;

  const ordA = orderMap.get(a.id);
  const ordB = orderMap.get(b.id);
  if (ordA !== undefined && ordB !== undefined) return ordA - ordB;
  if (ordA !== undefined) return -1;
  if (ordB !== undefined) return 1;

  const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
  const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
  if (tb !== ta) return tb - ta;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareSearchedSessions(
  a: SessionMeta,
  b: SessionMeta,
  fuzzyScoreMap: Map<string, number> | null,
  transcriptHitMap: Map<string, HostSessionSearchHit>,
  pinnedOrderMap: Map<string, number>,
  orderMap: Map<string, number>,
): number {
  if (fuzzyScoreMap) {
    const scoreA = fuzzyScoreMap.get(a.id);
    const scoreB = fuzzyScoreMap.get(b.id);
    if (scoreA !== undefined && scoreB !== undefined) {
      if (Math.abs(scoreA - scoreB) > 0.05) return scoreA - scoreB;
    } else if (scoreA !== undefined) {
      return -1;
    } else if (scoreB !== undefined) {
      return 1;
    } else {
      const hitsA = transcriptHitMap.get(a.id)?.matchCount ?? 0;
      const hitsB = transcriptHitMap.get(b.id)?.matchCount ?? 0;
      if (hitsB !== hitsA) return hitsB - hitsA;
    }
  }
  return compareSessions(a, b, pinnedOrderMap, orderMap);
}

function computeSessionStatus(
  data: { isStreaming: boolean; isLoadingHistory: boolean; pendingPermissions: readonly unknown[]; subagents: ReadonlyMap<string, { state?: { state?: string } | null }> } | undefined,
  act: { pendingPermission?: boolean; activePrompt?: boolean; runningTasks?: number; runningSubagents?: number } | undefined,
  hasPendingElicitation: boolean,
): SessionStatusType {
  if ((data && data.pendingPermissions.length > 0) || hasPendingElicitation || act?.pendingPermission) {
    return 'needs-action';
  }
  if (data?.isStreaming || act?.activePrompt || (act?.runningTasks ?? 0) > 0 || (act?.runningSubagents ?? 0) > 0) {
    return 'running';
  }
  if (data && !data.isLoadingHistory) {
    for (const sub of data.subagents.values()) {
      if (sub.state?.state === 'running' || sub.state?.state === 'requires_action') {
        return 'running';
      }
    }
  }
  return null;
}

function useSessionStatus(sessionId: SessionId): {
  type: SessionStatusType;
  runningTasks: number;
  runningSubagents: number;
} {
  const storeStatus = useStore(sessionStore, (s) =>
    computeSessionStatus(s.sessions.get(sessionId), undefined, false),
  );
  const hasPendingElicitation = elicitationStore((s) =>
    s.pending.some((item) => item.sessionId === sessionId),
  );
  const activity = sessionActivityStore((s) => s.bySession[sessionId]);
  const runningTasks = activity?.runningTasks ?? 0;
  const runningSubagents = activity?.runningSubagents ?? 0;

  const type =
    storeStatus === 'needs-action'
      ? 'needs-action'
      : computeSessionStatus(undefined, activity, hasPendingElicitation) ?? storeStatus;
  if (!type) return { type: null, runningTasks: 0, runningSubagents: 0 };
  return { type, runningTasks, runningSubagents };
}

function useFormatTime() {
  const { t } = useI18n();
  return useCallback((dateStr?: string): string => {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return '';
    const now = new Date();
    const diff = now.getTime() - date.getTime();
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return t('time.justNow');
    if (minutes < 60) return t('time.minutesAgo', { minutes });
    if (hours < 24) return t('time.hoursAgo', { hours });
    if (days < 7) return t('time.daysAgo', { days });
    return date.toLocaleDateString();
  }, [t]);
}

// Status dot class per agent connection status — shared by SessionItem (and
// any future agent-bearing surface). Mirrors the legacy AgentGroup colors.
const agentDotClass: Record<string, string> = {
  connected: styles.acpSessionItemAgentDotConnected,
  connecting: styles.acpSessionItemAgentDotConnecting,
  disconnected: styles.acpSessionItemAgentDotDisconnected,
  error: styles.acpSessionItemAgentDotError,
};

// ---------------------------------------------------------------------------
// SessionItem — renders a single session row
// ---------------------------------------------------------------------------

function SessionItem({
  session,
  isActive,
  isUnread,
  onSelect,
  agentName,
  agentStatus,
  showAgent,
  workspaceLabel,
  searchSnippet,
  customTitle,
  isPinned,
  canReorderZone,
  canAcceptOrderDrop,
  orderDropPosition,
  onDragStartOrder,
  onDragOverOrder,
  onDragLeaveOrder,
  onDropOrder,
  onDragEndOrder,
  isArchived,
  onTogglePin,
  onToggleArchive,
  onRename,
}: {
  session: SessionMeta;
  isActive: boolean;
  isUnread: boolean;
  onSelect?: (session: SessionMeta) => void;
  agentName?: string;
  agentStatus?: string;
  showAgent?: boolean;
  workspaceLabel?: string;
  searchSnippet?: string;
  customTitle?: string;
  isPinned: boolean;
  canReorderZone?: boolean;
  canAcceptOrderDrop?: boolean;
  orderDropPosition?: 'before' | 'after' | null;
  onDragStartOrder?: (sessionId: string) => void;
  onDragOverOrder?: (sessionId: string, position: 'before' | 'after') => void;
  onDragLeaveOrder?: (sessionId: string) => void;
  onDropOrder?: (sourceId: string, targetId: string, position: 'before' | 'after') => void;
  onDragEndOrder?: () => void;
  isArchived: boolean;
  onTogglePin: () => void;
  onToggleArchive: () => void;
  onRename: (nextTitle: string) => void;
}) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = usePlatform();
  const { getClient } = useAcpContext();
  const formatTime = useFormatTime();
  const { selectSession, deleteSession, forkSession, setActiveSession } = useSessions();
  const { type: status, runningTasks, runningSubagents } = useSessionStatus(session.id);
  const statusTitle = useMemo(() => {
    if (!status) return undefined;
    if (status === 'needs-action') return t('sessionList.statusNeedsAction');
    const details: string[] = [];
    if (runningTasks > 0) details.push(isZh ? `${runningTasks} 个后台任务` : `${runningTasks} task(s)`);
    if (runningSubagents > 0) details.push(isZh ? `${runningSubagents} 个子代理` : `${runningSubagents} subagent(s)`);
    return details.length > 0
      ? `${t('sessionList.statusRunning')} (${details.join(' · ')})`
      : t('sessionList.statusRunning');
  }, [status, runningTasks, runningSubagents, isZh, t]);
  const supportsFork = useAcpStore((s) => !!s.agents.get(session.agentId)?.capabilities?.sessionCapabilities?.fork);
  const supportsDelete = useAcpStore((s) => !!s.agents.get(session.agentId)?.capabilities?.sessionCapabilities?.delete);
  const [isForking, setIsForking] = useState(false);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const confirmDeleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (confirmDeleteTimerRef.current) clearTimeout(confirmDeleteTimerRef.current);
    };
  }, []);

  // Tracks an active native drag so the source row can dim, signalling where
  // the session is being dragged from. Cleared in onDragEnd (fires on drop,
  // escape, and every other drag termination).
  const [isDragging, setIsDragging] = useState(false);
  const displayTitle = customTitle || session.title || t('sessionList.defaultSessionTitle');

  const commitRename = () => {
    onRename(renameDraft);
    setIsRenaming(false);
  };

  const handleArchiveClick = () => {
    const willArchive = !isArchived;
    onToggleArchive();
    if (willArchive) {
      showToast({
        kind: status === 'running' ? 'warning' : 'info',
        message:
          status === 'running'
            ? isZh
              ? '已归档正在运行的会话'
              : 'Archived active session'
            : isZh
              ? '已归档会话'
              : 'Session archived',
        actionLabel: isZh ? '撤销' : 'Undo',
        onAction: () => onToggleArchive(),
      });
    } else {
      showToast({
        kind: 'info',
        message: isZh ? '已取消归档' : 'Session unarchived',
      });
    }
  };

  const handleCopyId = async () => {
    try {
      if (platform.clipboard?.writeText) {
        await platform.clipboard.writeText(session.id);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(session.id);
      } else {
        throw new Error('Clipboard unavailable');
      }
      showToast({
        kind: 'success',
        message: isZh ? '已复制会话 ID' : 'Copied session ID',
      });
    } catch {
      showToast({
        kind: 'error',
        message: isZh ? '复制失败' : 'Copy failed',
      });
    }
  };

  const handleExportMarkdown = async () => {
    try {
      const ok = await exportFullSessionToMarkdown(session.id, {
        title: displayTitle,
        cwd: session.cwd,
        agentId: session.agentId,
        getClient,
      });
      if (!ok) {
        showToast({
          kind: 'warning',
          message: isZh ? '会话暂无可导出的消息' : 'No messages to export',
        });
        return;
      }
      showToast({
        kind: 'success',
        message: isZh ? '已导出 Markdown' : 'Exported Markdown',
      });
    } catch {
      showToast({
        kind: 'error',
        message: isZh ? '加载会话历史失败，无法导出' : 'Failed to load session history for export',
      });
    }
  };

  const handleDeleteClick = () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      if (confirmDeleteTimerRef.current) clearTimeout(confirmDeleteTimerRef.current);
      confirmDeleteTimerRef.current = setTimeout(() => setConfirmDelete(false), 4000);
      showToast({
        kind: 'warning',
        message: isZh ? '再次点击删除以确认永久移除' : 'Click Delete again to confirm',
      });
      return;
    }
    if (confirmDeleteTimerRef.current) {
      clearTimeout(confirmDeleteTimerRef.current);
      confirmDeleteTimerRef.current = null;
    }
    setConfirmDelete(false);
    void deleteSession(session.id);
  };

  const isDraft = isDraftSessionId(session.id);
  const canDragOrder = Boolean(canReorderZone && !isDraft);
  const canDropOrder = Boolean(canReorderZone && !isDraft && canAcceptOrderDrop);

  return (
    <div
      className={`${styles.acpSessionItem}${isActive ? ` ${styles.acpSessionItemActive}` : ''}${isDragging ? ` ${styles.acpSessionItemDragging}` : ''}${isArchived ? ` ${styles.acpSessionItemArchived}` : ''}${workspaceLabel ? ` ${styles.acpSessionItemFlat}` : ''}${isPinned ? ` ${styles.acpSessionItemPinned}` : ''}${orderDropPosition === 'before' ? ` ${styles.acpSessionItemDropBefore}` : ''}${orderDropPosition === 'after' ? ` ${styles.acpSessionItemDropAfter}` : ''}`}
      onDragOver={
        canDropOrder
          ? (e) => {
              if (!Array.from(e.dataTransfer.types).includes(SESSION_ORDER_DRAG_MIME)) return;
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'move';
              const rect = e.currentTarget.getBoundingClientRect();
              const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
              onDragOverOrder?.(session.id, pos);
            }
          : undefined
      }
      onDragLeave={
        canDropOrder
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                onDragLeaveOrder?.(session.id);
              }
            }
          : undefined
      }
      onDrop={
        canDropOrder
          ? (e) => {
              if (!Array.from(e.dataTransfer.types).includes(SESSION_ORDER_DRAG_MIME)) return;
              e.preventDefault();
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
              const sourceId = e.dataTransfer.getData(SESSION_ORDER_DRAG_MIME);
              onDropOrder?.(sourceId, session.id, pos);
            }
          : undefined
      }
      onClick={() => {
        if (isRenaming) return;
        sessionUnreadStore.getState().markRead(session.id);
        if (!isActive) void selectSession(session.id);
        onSelect?.(session);
      }}
      role="option"
      aria-selected={isActive}
    >
      <span
        className={`${styles.acpSessionDragHandle}${isPinned && canDragOrder ? ` ${styles.acpSessionDragHandleVisible}` : ''}`}
        draggable={!isRenaming}
        onClick={(e) => e.stopPropagation()}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.setData(SESSION_DRAG_MIME, session.id);
          if (canDragOrder) {
            e.dataTransfer.setData(SESSION_ORDER_DRAG_MIME, session.id);
            e.dataTransfer.effectAllowed = 'copyMove';
            onDragStartOrder?.(session.id);
          } else {
            e.dataTransfer.effectAllowed = 'copy';
          }
          setIsDragging(true);
          const preview = document.createElement('div');
          preview.className = styles.acpSessionDragPreview;
          preview.textContent = displayTitle;
          preview.style.position = 'fixed';
          preview.style.top = '-1000px';
          document.body.appendChild(preview);
          e.dataTransfer.setDragImage(preview, 8, 8);
          setTimeout(() => preview.remove(), 0);
        }}
        onDragEnd={() => {
          setIsDragging(false);
          if (canDragOrder) onDragEndOrder?.();
        }}
        title={
          canDragOrder
            ? isPinned
              ? isZh ? '拖动调整置顶顺序，或拖至分屏' : 'Drag to reorder pinned or open in split'
              : isZh ? '拖动调整会话顺序，或拖至分屏' : 'Drag to reorder session or open in split'
            : isZh ? '拖至主区域分屏打开' : 'Drag to open in split pane'
        }
        aria-label={
          canDragOrder
            ? isPinned
              ? isZh ? '拖动调整置顶顺序' : 'Drag to reorder pinned session'
              : isZh ? '拖动调整会话顺序' : 'Drag to reorder session'
            : isZh ? '拖至分屏打开' : 'Drag session to split pane'
        }
      >
        <HolderOutlined />
      </span>
      <span className={`${styles.acpSessionItemIcon}${status ? ` ${styles[`acpSessionItemIcon${status === 'running' ? 'Running' : 'NeedsAction'}`]}` : ''}`} title={statusTitle}>
        {status === 'running' ? (
          <span className={styles.acpSessionItemSpinner} />
        ) : status === 'needs-action' ? (
          '!'
        ) : (
          <MessageOutlined />
        )}
      </span>
      <div className={styles.acpSessionItemContent}>
        {isRenaming ? (
          <input
            type="text"
            className={styles.acpSessionItemRenameInput}
            value={renameDraft}
            autoFocus
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setRenameDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === 'Enter') commitRename();
              if (e.key === 'Escape') setIsRenaming(false);
            }}
          />
        ) : (
          <div className={styles.acpSessionItemTitleRow}>
            <span className={styles.acpSessionItemTitle} title={displayTitle}>
              {displayTitle}
            </span>
            {isUnread && !isActive && !status && (
              <span
                className={styles.acpSessionItemUnreadDot}
                title={isZh ? '有未读的新回复' : 'Unread update'}
              />
            )}
          </div>
        )}
        <div className={styles.acpSessionItemMeta}>
          {status === 'needs-action' && (
            <span className={styles.acpSessionItemApprovalBadge}>
              {isZh ? '待审批' : 'Approval'}
            </span>
          )}
          {workspaceLabel && (
            <span className={styles.acpSessionItemWsTag} title={session.cwd}>
              {workspaceLabel}
            </span>
          )}
          {showAgent && agentName && (
            <span className={styles.acpSessionItemAgent}>
              <span className={`${styles.acpSessionItemAgentDot} ${agentDotClass[agentStatus ?? 'disconnected'] || ''}`} />
              {agentName}
            </span>
          )}
          {isArchived && (
            <span className={styles.acpSessionItemArchivedTag}>
              {isZh ? '已归档' : 'Archived'}
            </span>
          )}
          <span className={styles.acpSessionItemTime}>{formatTime(session.updatedAt)}</span>
        </div>
        {searchSnippet && (
          <div className={styles.acpSessionItemSnippet} title={searchSnippet}>
            {searchSnippet}
          </div>
        )}
      </div>
      <span className={styles.acpSessionItemMenuWrap} onClick={(e) => e.stopPropagation()}>
        {!isDraft && (
          <button
            type="button"
            className={`${styles.acpSessionItemPin}${isPinned ? ` ${styles.acpSessionItemPinActive}` : ''}`}
            onClick={onTogglePin}
            aria-label={isPinned ? (isZh ? '取消置顶' : 'Unpin session') : (isZh ? '置顶会话' : 'Pin session')}
            aria-pressed={isPinned}
            title={isPinned ? (isZh ? '取消置顶' : 'Unpin session') : (isZh ? '置顶会话' : 'Pin session')}
          >
            {isPinned ? <PushpinFilled /> : <PushpinOutlined />}
          </button>
        )}
        <Dropdown placement="bottom-end">
          <Dropdown.Trigger asChild>
            <button
              type="button"
              className={styles.acpSessionItemMore}
              aria-label={isZh ? '会话操作' : 'Session actions'}
              title={isZh ? '会话操作' : 'Session actions'}
            >
              <MoreOutlined />
            </button>
          </Dropdown.Trigger>
          <Dropdown.Content width={178}>
            {isDraft ? (
              <Dropdown.Item
                icon={<CloseOutlined />}
                label={isZh ? '放弃新会话' : 'Discard draft'}
                onClick={() => discardDraftSession(session.id)}
              />
            ) : (
              <>
            <Dropdown.Item
              icon={isPinned ? <PushpinFilled /> : <PushpinOutlined />}
              label={isPinned ? (isZh ? '取消置顶' : 'Unpin') : (isZh ? '置顶会话' : 'Pin session')}
              onClick={onTogglePin}
            />
            <Dropdown.Item
              icon={<EditOutlined />}
              label={isZh ? '重命名' : 'Rename'}
              onClick={() => {
                setRenameDraft(displayTitle);
                setIsRenaming(true);
              }}
            />
            <Dropdown.Item
              icon={<CopyOutlined />}
              label={isZh ? '复制会话 ID' : 'Copy Session ID'}
              onClick={() => void handleCopyId()}
            />
            <Dropdown.Item
              icon={<DownloadOutlined />}
              label={isZh ? '导出 Markdown' : 'Export Markdown'}
              onClick={() => void handleExportMarkdown()}
            />
            <Dropdown.Item
              icon={<InboxOutlined />}
              label={isArchived ? (isZh ? '取消归档' : 'Unarchive') : (isZh ? '归档会话' : 'Archive')}
              onClick={handleArchiveClick}
            />
            {supportsFork && (
              <Dropdown.Item
                icon={<ForkOutlined />}
                label={t('sessionList.forkSession')}
                disabled={isForking}
                onClick={async () => {
                  if (isForking) return;
                  setIsForking(true);
                  try {
                    const newId = await forkSession(session.id);
                    setActiveSession(newId);
                    showToast({
                      kind: 'success',
                      message: isZh ? '已分叉为新会话' : 'Session forked',
                    });
                  } catch (err) {
                    console.error('Failed to fork session:', err);
                  } finally {
                    setIsForking(false);
                  }
                }}
              />
            )}
            {supportsDelete && (
              <Dropdown.Item
                icon={<CloseOutlined />}
                label={
                  confirmDelete
                    ? isZh ? '确认删除？' : 'Confirm delete?'
                    : t('sessionList.deleteSession')
                }
                keepOpen={!confirmDelete}
                onClick={handleDeleteClick}
              />
            )}
              </>
            )}
          </Dropdown.Content>
        </Dropdown>
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// WorkspaceGroup — renders a workspace and its sessions
// ---------------------------------------------------------------------------

function WorkspaceGroup({
  cwd,
  workspace,
  isWorkspaceActive,
  collapsed,
  canDrag,
  isDragging,
  dropPosition,
  onToggleCollapsed,
  onExpand,
  onDragStartWorkspace,
  onDragOverWorkspace,
  onDragLeaveWorkspace,
  onDropWorkspace,
  onDragEndWorkspace,
  onSelectSession,
  searchQuery,
  fuzzyScoreMap,
  fullTextSearch,
  activeOnly,
  activeSet,
  transcriptHitMap,
  archiveFilter,
  pinnedOrderMap,
  orderMap,
  draggingSession,
  sessionDropTarget,
  onDragStartSessionOrder,
  onDragOverSessionOrder,
  onDragLeaveSessionOrder,
  onDropSessionOrder,
  onDragEndSessionOrder,
  archivedSet,
  unreadIds,
  customTitles,
  onTogglePin,
  onToggleArchive,
  onRename,
}: {
  cwd: string;
  workspace: WorkspaceState;
  isWorkspaceActive: boolean;
  collapsed: boolean;
  canDrag: boolean;
  isDragging: boolean;
  dropPosition: 'before' | 'after' | null;
  onToggleCollapsed: () => void;
  onExpand: () => void;
  onDragStartWorkspace: (cwd: string) => void;
  onDragOverWorkspace: (cwd: string, position: 'before' | 'after') => void;
  onDragLeaveWorkspace: (cwd: string) => void;
  onDropWorkspace: (sourceCwd: string, targetCwd: string, position: 'before' | 'after') => void;
  onDragEndWorkspace: () => void;
  onSelectSession?: (session: SessionMeta) => void;
  searchQuery: string;
  fuzzyScoreMap: Map<string, number> | null;
  fullTextSearch: boolean;
  activeOnly: boolean;
  activeSet: Set<string>;
  transcriptHitMap: Map<string, HostSessionSearchHit>;
  archiveFilter: ArchiveFilterMode;
  pinnedOrderMap: Map<string, number>;
  orderMap: Map<string, number>;
  draggingSession: { sessionId: string; zone: SessionZone; scope: string } | null;
  sessionDropTarget: { sessionId: string; position: 'before' | 'after' } | null;
  onDragStartSessionOrder: (sessionId: string, zone: SessionZone, scope: string) => void;
  onDragOverSessionOrder: (sessionId: string, zone: SessionZone, scope: string, position: 'before' | 'after') => void;
  onDragLeaveSessionOrder: (sessionId: string) => void;
  onDropSessionOrder: (
    sourceId: string,
    targetId: string,
    zone: SessionZone,
    scope: string,
    zoneIds: string[],
    position: 'before' | 'after',
  ) => void;
  onDragEndSessionOrder: () => void;
  archivedSet: Set<string>;
  unreadIds: Set<string>;
  customTitles: Record<string, string>;
  onTogglePin: (sessionId: string) => void;
  onToggleArchive: (sessionId: string) => void;
  onRename: (sessionId: string, nextTitle: string) => void;
}) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const { removeWorkspace } = useWorkspaces();
  const agents = useAcpStore((s) => s.agents);
  const { activeSessionId, setActiveSession, loadMoreSessions } = useSessions();
  const [visibleCap, setVisibleCap] = useState(WORKSPACE_WATERMARK);
  const isFiltered = Boolean(searchQuery.trim() || activeOnly);
  const effectiveCollapsed = collapsed && !isFiltered;

  const sessions = useMemo(
    () => Array.from(workspace.sessions.values()),
    [workspace.sessions],
  );

  // Filter by search (fuzzy title/id/cwd + optional full-text hits), active-only
  // toggle & archive mode, then sort by search relevance or manual zone order.
  const sortedSessions = useMemo(() => {
    return sessions
      .filter((s) => {
        const isArch = archivedSet.has(s.id);
        if (archiveFilter === 'hide' && isArch) return false;
        if (archiveFilter === 'only' && !isArch) return false;
        if (activeOnly && !activeSet.has(s.id)) return false;
        if (fuzzyScoreMap) {
          if (!fuzzyScoreMap.has(s.id) && !(fullTextSearch && transcriptHitMap.has(s.id))) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) =>
        compareSearchedSessions(a, b, fuzzyScoreMap, transcriptHitMap, pinnedOrderMap, orderMap),
      );
  }, [
    sessions,
    fuzzyScoreMap,
    fullTextSearch,
    activeOnly,
    activeSet,
    transcriptHitMap,
    archiveFilter,
    archivedSet,
    pinnedOrderMap,
    orderMap,
  ]);

  const { pinnedIdsInWorkspace, normalIdsInWorkspace } = useMemo(() => {
    const pinnedIds: string[] = [];
    const normalIds: string[] = [];
    for (const s of sortedSessions) {
      if (isDraftSessionId(s.id)) continue;
      if (pinnedOrderMap.has(s.id)) pinnedIds.push(s.id);
      else normalIds.push(s.id);
    }
    return { pinnedIdsInWorkspace: pinnedIds, normalIdsInWorkspace: normalIds };
  }, [sortedSessions, pinnedOrderMap]);

  const canReorderPinned = pinnedIdsInWorkspace.length > 1 && !isFiltered;
  const canReorderNormal = normalIdsInWorkspace.length > 1 && !isFiltered;

  // Apply 5-item watermark per workspace when not filtering, while always
  // keeping pinned, active, unread, running, or pending-approval sessions visible.
  const { displayedSessions, hiddenCount } = useMemo(() => {
    if (isFiltered || sortedSessions.length <= visibleCap) {
      return { displayedSessions: sortedSessions, hiddenCount: 0 };
    }
    const visible: SessionMeta[] = [];
    const overflow: SessionMeta[] = [];
    for (let i = 0; i < sortedSessions.length; i++) {
      const s = sortedSessions[i];
      const mustShow =
        i < visibleCap ||
        s.id === activeSessionId ||
        isDraftSessionId(s.id) ||
        pinnedOrderMap.has(s.id) ||
        unreadIds.has(s.id) ||
        activeSet.has(s.id);
      if (mustShow) visible.push(s);
      else overflow.push(s);
    }
    return { displayedSessions: visible, hiddenCount: overflow.length };
  }, [isFiltered, sortedSessions, visibleCap, activeSessionId, pinnedOrderMap, unreadIds, activeSet]);

  const showAgent = agents.size > 1;
  const agentList = Array.from(agents.values());
  const directNew = agentList.length === 1;

  const hasMore = sessions.length > 0 && Array.from(workspace.sessionListCursors.keys())
    .some((agentId) => agents.get(agentId)?.status === 'connected');
  const loadingMoreRef = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const handleLoadMore = useCallback(async () => {
    if (loadingMoreRef.current) return;
    const cursors = acpStore.getState().workspaces.get(cwd)?.sessionListCursors;
    if (!cursors) return;
    const agentIds = Array.from(cursors.keys()).filter((agentId) => acpStore.getState().agents.get(agentId)?.status === 'connected');
    if (agentIds.length === 0) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const results = await Promise.allSettled(agentIds.map((agentId) => loadMoreSessions(agentId, cwd)));
      for (const result of results) {
        if (result.status === 'rejected') console.error('Failed to load more sessions:', result.reason);
      }
      setVisibleCap((c) => c + 10);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [loadMoreSessions, cwd]);

  const handleNewSession = useCallback((agentId?: string) => {
    const target = agentId ?? (agentList.length === 1 ? agentList[0].id : undefined);
    if (!target) return;
    onExpand();
    const id = createDraftSession(target, cwd);
    setActiveSession(id);
    const meta = acpStore.getState().workspaces.get(cwd)?.sessions.get(id);
    if (meta) onSelectSession?.(meta);
  }, [agentList, setActiveSession, cwd, onExpand, onSelectSession]);

  const handleRemove = useCallback(() => {
    removeWorkspace(cwd);
  }, [removeWorkspace, cwd]);

  if (isFiltered && sortedSessions.length === 0) {
    return null;
  }

  return (
    <div
      className={`${styles.acpSessionWorkspaceGroup}${isWorkspaceActive ? ` ${styles.acpSessionWorkspaceGroupActive}` : ''}${isDragging ? ` ${styles.acpSessionWorkspaceGroupDragging}` : ''}`}
    >
      <div
        className={`${styles.acpSessionWorkspaceHeader}${dropPosition === 'before' ? ` ${styles.acpSessionWorkspaceHeaderDropBefore}` : ''}${dropPosition === 'after' ? ` ${styles.acpSessionWorkspaceHeaderDropAfter}` : ''}`}
        onDragOver={(e) => {
          if (!canDrag || !Array.from(e.dataTransfer.types).includes(WORKSPACE_DRAG_MIME)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'move';
          const rect = e.currentTarget.getBoundingClientRect();
          const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
          onDragOverWorkspace(cwd, pos);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            onDragLeaveWorkspace(cwd);
          }
        }}
        onDrop={(e) => {
          if (!canDrag || !Array.from(e.dataTransfer.types).includes(WORKSPACE_DRAG_MIME)) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
          const sourceCwd = e.dataTransfer.getData(WORKSPACE_DRAG_MIME);
          onDropWorkspace(sourceCwd, cwd, pos);
        }}
        onClick={onToggleCollapsed}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleCollapsed();
          }
        }}
        role="button"
        tabIndex={0}
        aria-expanded={!effectiveCollapsed}
        title={cwd}
      >
        <span className={styles.acpSessionWorkspaceHeaderLeft}>
          {canDrag && (
            <span
              className={`${styles.acpSessionDragHandle} ${styles.acpSessionDragHandleVisible}`}
              draggable
              onClick={(e) => e.stopPropagation()}
              onDragStart={(e) => {
                e.stopPropagation();
                e.dataTransfer.setData(WORKSPACE_DRAG_MIME, cwd);
                e.dataTransfer.effectAllowed = 'move';
                const preview = document.createElement('div');
                preview.className = styles.acpSessionDragPreview;
                preview.textContent = getWorkspaceName(cwd);
                preview.style.position = 'fixed';
                preview.style.top = '-1000px';
                document.body.appendChild(preview);
                e.dataTransfer.setDragImage(preview, 8, 8);
                setTimeout(() => preview.remove(), 0);
                onDragStartWorkspace(cwd);
              }}
              onDragEnd={() => onDragEndWorkspace()}
              title={isZh ? '拖动调整工作区顺序' : 'Drag to reorder workspace'}
              aria-label={isZh ? '拖动调整工作区顺序' : 'Drag to reorder workspace'}
            >
              <HolderOutlined />
            </span>
          )}
          <span className={`${styles.acpSessionWorkspaceHeaderFolder}${effectiveCollapsed ? '' : ` ${styles.acpSessionWorkspaceHeaderFolderOpen}`}`}>
            {effectiveCollapsed ? <FolderOutlined /> : <FolderOpenOutlined />}
          </span>
          <span className={styles.acpSessionWorkspaceHeaderName}>{getWorkspaceName(cwd)}</span>
          {sortedSessions.length > 0 && (
            <span className={styles.acpSessionWorkspaceHeaderCount}>{sortedSessions.length}</span>
          )}
        </span>
        <div className={styles.acpSessionWorkspaceHeaderActions}>
          <span className={styles.acpSessionWorkspaceHeaderMoreWrap} onClick={(e) => e.stopPropagation()}>
            {directNew ? (
              <button
                className={styles.acpSessionWorkspaceHeaderAdd}
                onClick={() => void handleNewSession()}
                aria-label={t('sessionList.newSession')}
                title={t('sessionList.newSession')}
              >
                <PlusOutlined />
              </button>
            ) : (
              <Dropdown placement="bottom-end">
                <Dropdown.Trigger asChild>
                  <button
                    className={styles.acpSessionWorkspaceHeaderAdd}
                    aria-label={t('sessionList.newSession')}
                    title={t('sessionList.newSession')}
                  >
                    <PlusOutlined />
                  </button>
                </Dropdown.Trigger>
                <Dropdown.Content width={180}>
                  {agentList.map((agent) => (
                    <Dropdown.Item
                      key={agent.id}
                      label={getAgentName(agent)}
                      onClick={() => void handleNewSession(agent.id)}
                    />
                  ))}
                </Dropdown.Content>
              </Dropdown>
            )}
            <Dropdown placement="bottom-end">
              <Dropdown.Trigger asChild>
                <button
                  className={styles.acpSessionWorkspaceHeaderMore}
                  aria-label={t('sessionList.workspaceActions')}
                  title={t('sessionList.workspaceActions')}
                >
                  <MoreOutlined />
                </button>
              </Dropdown.Trigger>
              <Dropdown.Content width={180}>
                <Dropdown.Item
                  icon={<DeleteOutlined />}
                  label={t('sessionList.removeWorkspace')}
                  onClick={handleRemove}
                />
              </Dropdown.Content>
            </Dropdown>
          </span>
        </div>
      </div>
      {!effectiveCollapsed && (
        <div className={styles.acpSessionWorkspaceBody}>
          {displayedSessions.map((s) => {
            const agent = agents.get(s.agentId);
            const hit = fullTextSearch && searchQuery.trim() ? transcriptHitMap.get(s.id) : undefined;
            const isPinned = pinnedOrderMap.has(s.id);
            const zone: SessionZone = isPinned ? 'pinned' : 'normal';
            const zoneIds = isPinned ? pinnedIdsInWorkspace : normalIdsInWorkspace;
            const canReorderZone = isPinned ? canReorderPinned : canReorderNormal;
            const canAcceptOrderDrop =
              !draggingSession ||
              (draggingSession.zone === zone &&
                draggingSession.scope === cwd &&
                draggingSession.sessionId !== s.id);
            return (
              <SessionItem
                key={s.id}
                session={s}
                isActive={activeSessionId === s.id}
                isUnread={unreadIds.has(s.id)}
                onSelect={onSelectSession}
                agentName={getAgentName(agent ?? undefined)}
                agentStatus={agent?.status}
                showAgent={showAgent}
                searchSnippet={hit?.snippet}
                customTitle={customTitles[s.id]}
                isPinned={isPinned}
                canReorderZone={canReorderZone}
                canAcceptOrderDrop={canAcceptOrderDrop}
                orderDropPosition={
                  sessionDropTarget &&
                  sessionDropTarget.sessionId === s.id &&
                  draggingSession?.sessionId !== s.id
                    ? sessionDropTarget.position
                    : null
                }
                onDragStartOrder={(sid) => onDragStartSessionOrder(sid, zone, cwd)}
                onDragOverOrder={(sid, pos) => onDragOverSessionOrder(sid, zone, cwd, pos)}
                onDragLeaveOrder={onDragLeaveSessionOrder}
                onDropOrder={(sourceId, targetId, pos) =>
                  onDropSessionOrder(sourceId, targetId, zone, cwd, zoneIds, pos)
                }
                onDragEndOrder={onDragEndSessionOrder}
                isArchived={archivedSet.has(s.id)}
                onTogglePin={() => onTogglePin(s.id)}
                onToggleArchive={() => onToggleArchive(s.id)}
                onRename={(nextTitle) => onRename(s.id, nextTitle)}
              />
            );
          })}
          {!isFiltered && (hiddenCount > 0 || visibleCap > WORKSPACE_WATERMARK) && (
            <div className={styles.acpSessionWatermarkRow}>
              {hiddenCount > 0 && (
                <button
                  type="button"
                  className={styles.acpSessionWatermarkBtn}
                  onClick={() => setVisibleCap((c) => c + 8)}
                >
                  {isZh ? `展开更多 (+${Math.min(hiddenCount, 8)} / 余 ${hiddenCount})` : `Show more (${hiddenCount} more)`}
                </button>
              )}
              {visibleCap > WORKSPACE_WATERMARK && (
                <button
                  type="button"
                  className={styles.acpSessionWatermarkBtn}
                  onClick={() => setVisibleCap(WORKSPACE_WATERMARK)}
                >
                  {isZh ? '收起' : 'Show less'}
                </button>
              )}
            </div>
          )}
          {hasMore && hiddenCount === 0 && (
            <div className={styles.acpSessionLoadMore}>
              <button
                className={styles.acpSessionLoadMoreBtn}
                onClick={() => void handleLoadMore()}
                disabled={loadingMore}
              >
                {loadingMore ? '...' : t('sessionList.loadMore')}
              </button>
            </div>
          )}
          {sortedSessions.length === 0 && (
            <div className={styles.acpSessionWorkspaceEmpty}>
              {t('sessionList.workspaceEmpty')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// SessionList — top-level orchestrator
// ---------------------------------------------------------------------------

export function SessionList({ onSelectSession }: { onSelectSession?: (session: SessionMeta) => void } = {}) {
  const { workspaces, addWorkspace, reorderWorkspaces, activeWorkspaceCwd } = useWorkspaces();
  const agents = useAcpStore((s) => s.agents);
  const { activeSessionId, selectSession } = useSessions();
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = usePlatform();
  const openFilePicker = platform.dialogs?.openFilePicker;
  const readDirectory = platform.fs?.readDirectory;
  const searchTranscriptsFn = platform.sessionInspector?.searchTranscripts;
  const quickChatCwd = quickChatStore((s) => s.cwd);
  const quickChatSegments = quickChatStore((s) => s.segments);
  const hasQuickChat = Boolean(platform.quickChat || quickChatCwd);

  useEffect(() => {
    if (!platform.quickChat) return;
    void quickChatStore.getState().hydrateFromServer(platform.quickChat);
  }, [platform.quickChat]);

  const {
    pinned,
    order,
    archived,
    titles,
    togglePin,
    reorderPinned,
    reorderSessionOrder,
    toggleArchive,
    renameSession,
  } = useSessionPrefs(platform.sessionPrefs);
  const unreadIds = sessionUnreadStore((s) => s.unreadIds);
  const pinnedOrderMap = useMemo(() => {
    const map = new Map<string, number>();
    pinned.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [pinned]);
  const orderMap = useMemo(() => {
    const map = new Map<string, number>();
    order.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [order]);
  const archivedSet = useMemo(() => new Set(archived), [archived]);

  const storeActiveKey = useStore(sessionStore, (s) => {
    const active: string[] = [];
    for (const [sid, data] of s.sessions) {
      if (computeSessionStatus(data, undefined, false) !== null) {
        active.push(sid);
      }
    }
    active.sort();
    return active.join(',');
  });
  const pendingElicitations = elicitationStore((s) => s.pending);
  const activityBySession = sessionActivityStore((s) => s.bySession);
  const activeSet = useMemo(() => {
    const set = new Set<string>();
    if (storeActiveKey) {
      for (const id of storeActiveKey.split(',')) {
        if (id) set.add(id);
      }
    }
    for (const item of pendingElicitations) {
      if (item.sessionId) set.add(item.sessionId);
    }
    for (const [sid, act] of Object.entries(activityBySession)) {
      if (
        act &&
        (act.activePrompt ||
          act.runningTasks > 0 ||
          act.runningSubagents > 0 ||
          Boolean(act.pendingPermission))
      ) {
        set.add(sid);
      }
    }
    return set;
  }, [storeActiveKey, pendingElicitations, activityBySession]);

  const [searchQuery, setSearchQuery] = useState('');
  const [fullTextSearch, setFullTextSearch] = useState(false);
  const [activeOnly, setActiveOnly] = useState(false);
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilterMode>('hide');
  const [grouping, setGrouping] = useState<GroupingMode>(() =>
    readUiPref('acp_session_group', 'acp:ui:session-group', 'workspace', ['workspace', 'flat'] as const),
  );
  const [collapsedCwds, setCollapsedCwds] = useState<Set<string>>(() => readCollapsedWorkspaces());

  // Automatically expand the owning workspace when a newly created draft session becomes active (e.g. via /new).
  useEffect(() => {
    if (!activeSessionId || !isDraftSessionId(activeSessionId)) return;
    const state = acpStore.getState();
    let ownerCwd: string | null = null;
    for (const [cwd, ws] of state.workspaces) {
      if (ws.sessions.has(activeSessionId)) {
        ownerCwd = cwd;
        break;
      }
    }
    if (!ownerCwd) return;
    setCollapsedCwds((prev) => {
      if (!prev.has(ownerCwd!)) return prev;
      const next = new Set(prev);
      next.delete(ownerCwd!);
      writeCollapsedWorkspaces(next);
      return next;
    });
  }, [activeSessionId]);
  const [draggingWorkspaceCwd, setDraggingWorkspaceCwd] = useState<string | null>(null);
  const [workspaceDropTarget, setWorkspaceDropTarget] = useState<{
    cwd: string;
    position: 'before' | 'after';
  } | null>(null);
  const [draggingSession, setDraggingSession] = useState<{
    sessionId: string;
    zone: SessionZone;
    scope: string;
  } | null>(null);
  const [sessionDropTarget, setSessionDropTarget] = useState<{
    sessionId: string;
    position: 'before' | 'after';
  } | null>(null);
  const [dirPickerOpen, setDirPickerOpen] = useState(false);
  const [transcriptHits, setTranscriptHits] = useState<HostSessionSearchHit[]>([]);
  const [searchingTranscripts, setSearchingTranscripts] = useState(false);

  const quickChatSegmentIdSet = useMemo(
    () => new Set(quickChatSegments.map((s) => s.sessionId)),
    [quickChatSegments],
  );

  const quickChatActiveSeg = useMemo(
    () => getQuickChatActiveSegment(quickChatSegments),
    [quickChatSegments],
  );
  const isQuickChatActive = isQuickChatSessionId(activeSessionId, quickChatSegments);
  const isQuickChatRunning = Boolean(
    quickChatActiveSeg && activeSet.has(quickChatActiveSeg.sessionId),
  );
  const isQuickChatUnread = Boolean(
    quickChatActiveSeg && !isQuickChatActive && unreadIds.has(quickChatActiveSeg.sessionId),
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

  const workspaceList = useMemo(
    () => workspaces.map((ws) => [ws.cwd, ws] as const),
    [workspaces],
  );

  const allSessions = useMemo(() => {
    const out: SessionMeta[] = [];
    for (const [, ws] of workspaceList) {
      for (const s of ws.sessions.values()) {
        if (s.id === QUICK_CHAT_DRAFT_ID || quickChatSegmentIdSet.has(s.id)) continue;
        out.push(s);
      }
    }
    return out;
  }, [workspaceList, quickChatSegmentIdSet]);

  const activeVisibleCount = useMemo(() => {
    let count = 0;
    for (const s of allSessions) {
      const isArch = archivedSet.has(s.id);
      if (archiveFilter === 'hide' && isArch) continue;
      if (archiveFilter === 'only' && !isArch) continue;
      if (activeSet.has(s.id)) count += 1;
    }
    return count;
  }, [allSessions, archivedSet, archiveFilter, activeSet]);

  // Fuzzy title/id/cwd index (default instant local search via fuse.js).
  const fuzzyIndex = useMemo(
    () =>
      new Fuse(
        allSessions.map((s) => ({
          id: s.id,
          title: titles[s.id] || s.title || '',
          cwd: s.cwd,
        })),
        {
          keys: [
            { name: 'title', weight: 0.75 },
            { name: 'id', weight: 0.15 },
            { name: 'cwd', weight: 0.1 },
          ],
          includeScore: true,
          ignoreLocation: true,
          threshold: 0.4,
          minMatchCharLength: 1,
        },
      ),
    [allSessions, titles],
  );

  const fuzzyScoreMap = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return null;
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    let scores: Map<string, number> | null = null;
    for (const token of tokens) {
      const hits = fuzzyIndex.search(token);
      const tokenScores = new Map<string, number>();
      for (const hit of hits) {
        tokenScores.set(hit.item.id, hit.score ?? 1);
      }
      if (scores === null) {
        scores = tokenScores;
      } else {
        const intersected = new Map<string, number>();
        for (const [id, prevScore] of scores) {
          const nextScore = tokenScores.get(id);
          if (nextScore !== undefined) {
            intersected.set(id, prevScore + nextScore);
          }
        }
        scores = intersected;
      }
      if (scores.size === 0) break;
    }
    return scores ?? new Map<string, number>();
  }, [fuzzyIndex, searchQuery]);

  // Opt-in full-text host transcript search (only active when fullTextSearch is toggled on).
  const allSessionIdsKey = useMemo(() => allSessions.map((s) => s.id).join(','), [allSessions]);
  const prevFullTextRef = useRef(fullTextSearch);
  useEffect(() => {
    const justToggledOn = !prevFullTextRef.current && fullTextSearch;
    prevFullTextRef.current = fullTextSearch;
    const q = searchQuery.trim();
    if (!fullTextSearch || !searchTranscriptsFn || q.length < 2 || !allSessionIdsKey) {
      setTranscriptHits([]);
      setSearchingTranscripts(false);
      return;
    }
    let cancelled = false;
    setSearchingTranscripts(true);
    const ids = allSessionIdsKey.split(',').filter(Boolean);
    const delayMs = justToggledOn ? 0 : 260;
    const timer = window.setTimeout(() => {
      void searchTranscriptsFn(q, ids, 25)
        .then((hits) => {
          if (!cancelled) setTranscriptHits(hits ?? []);
        })
        .catch(() => {
          if (!cancelled) setTranscriptHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearchingTranscripts(false);
        });
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [fullTextSearch, searchQuery, searchTranscriptsFn, allSessionIdsKey]);

  const transcriptHitMap = useMemo(() => {
    const map = new Map<string, HostSessionSearchHit>();
    if (!fullTextSearch) return map;
    for (const hit of transcriptHits) map.set(hit.sessionId, hit);
    return map;
  }, [fullTextSearch, transcriptHits]);

  const isFiltered = Boolean(searchQuery.trim() || activeOnly);

  const flatSessions = useMemo(() => {
    if (grouping !== 'flat') return [];
    return allSessions
      .filter((s) => {
        const isArch = archivedSet.has(s.id);
        if (archiveFilter === 'hide' && isArch) return false;
        if (archiveFilter === 'only' && !isArch) return false;
        if (activeOnly && !activeSet.has(s.id)) return false;
        if (fuzzyScoreMap) {
          if (!fuzzyScoreMap.has(s.id) && !(fullTextSearch && transcriptHitMap.has(s.id))) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) =>
        compareSearchedSessions(a, b, fuzzyScoreMap, transcriptHitMap, pinnedOrderMap, orderMap),
      );
  }, [
    grouping,
    allSessions,
    fuzzyScoreMap,
    fullTextSearch,
    activeOnly,
    activeSet,
    archiveFilter,
    archivedSet,
    pinnedOrderMap,
    orderMap,
    transcriptHitMap,
  ]);

  const { flatPinnedIds, flatNormalIds } = useMemo(() => {
    const pinnedIds: string[] = [];
    const normalIds: string[] = [];
    for (const s of flatSessions) {
      if (isDraftSessionId(s.id)) continue;
      if (pinnedOrderMap.has(s.id)) pinnedIds.push(s.id);
      else normalIds.push(s.id);
    }
    return { flatPinnedIds: pinnedIds, flatNormalIds: normalIds };
  }, [flatSessions, pinnedOrderMap]);
  const canReorderFlatPinned = flatPinnedIds.length > 1 && !isFiltered;
  const canReorderFlatNormal = flatNormalIds.length > 1 && !isFiltered;

  const handleAddClick = useCallback(() => {
    if (readDirectory) {
      setDirPickerOpen(true);
      return;
    }
    if (!openFilePicker) return;
    openFilePicker({ directory: true })
      .then((dir) => {
        if (dir) addWorkspace(dir);
      })
      .catch(console.error);
  }, [readDirectory, openFilePicker, addWorkspace]);

  const cycleArchiveFilter = useCallback(() => {
    setArchiveFilter((prev) => (prev === 'hide' ? 'all' : prev === 'all' ? 'only' : 'hide'));
  }, []);

  const toggleGrouping = useCallback(() => {
    setGrouping((prev) => {
      const next: GroupingMode = prev === 'workspace' ? 'flat' : 'workspace';
      writeUiPref('acp_session_group', 'acp:ui:session-group', next);
      return next;
    });
  }, []);

  const allWorkspacesCollapsed =
    workspaceList.length > 0 && workspaceList.every(([cwd]) => collapsedCwds.has(cwd));

  const toggleWorkspaceCollapsed = useCallback((cwd: string) => {
    setCollapsedCwds((prev) => {
      const next = new Set(prev);
      if (next.has(cwd)) next.delete(cwd);
      else next.add(cwd);
      writeCollapsedWorkspaces(next);
      return next;
    });
  }, []);

  const expandWorkspace = useCallback((cwd: string) => {
    setCollapsedCwds((prev) => {
      if (!prev.has(cwd)) return prev;
      const next = new Set(prev);
      next.delete(cwd);
      writeCollapsedWorkspaces(next);
      return next;
    });
  }, []);

  const toggleAllWorkspacesCollapsed = useCallback(() => {
    setCollapsedCwds((prev) => {
      const allCollapsed =
        workspaceList.length > 0 && workspaceList.every(([cwd]) => prev.has(cwd));
      const next = allCollapsed ? new Set<string>() : new Set(workspaceList.map(([cwd]) => cwd));
      writeCollapsedWorkspaces(next);
      return next;
    });
  }, [workspaceList]);

  const canDragWorkspaces =
    grouping === 'workspace' && workspaceList.length > 1 && !isFiltered;

  const handleWorkspaceDragStart = useCallback((cwd: string) => {
    setDraggingWorkspaceCwd(cwd);
  }, []);

  const handleWorkspaceDragOver = useCallback(
    (cwd: string, position: 'before' | 'after') => {
      if (draggingWorkspaceCwd && draggingWorkspaceCwd === cwd) {
        setWorkspaceDropTarget((prev) => (prev ? null : prev));
        return;
      }
      setWorkspaceDropTarget((prev) =>
        prev && prev.cwd === cwd && prev.position === position ? prev : { cwd, position },
      );
    },
    [draggingWorkspaceCwd],
  );

  const handleWorkspaceDragLeave = useCallback((cwd: string) => {
    setWorkspaceDropTarget((prev) => (prev && prev.cwd === cwd ? null : prev));
  }, []);

  const handleWorkspaceDragEnd = useCallback(() => {
    setDraggingWorkspaceCwd(null);
    setWorkspaceDropTarget(null);
  }, []);

  const handleWorkspaceDrop = useCallback(
    (rawSourceCwd: string, targetCwd: string, position: 'before' | 'after') => {
      const sourceCwd = rawSourceCwd || draggingWorkspaceCwd || '';
      setDraggingWorkspaceCwd(null);
      setWorkspaceDropTarget(null);
      if (!sourceCwd || sourceCwd === targetCwd) return;
      const currentOrder = workspaceList.map(([cwd]) => cwd);
      if (!currentOrder.includes(sourceCwd) || !currentOrder.includes(targetCwd)) return;
      const withoutSource = currentOrder.filter((cwd) => cwd !== sourceCwd);
      const targetIdx = withoutSource.indexOf(targetCwd);
      if (targetIdx === -1) return;
      const insertAt = position === 'before' ? targetIdx : targetIdx + 1;
      withoutSource.splice(insertAt, 0, sourceCwd);
      reorderWorkspaces(withoutSource);
    },
    [draggingWorkspaceCwd, workspaceList, reorderWorkspaces],
  );

  const handleSessionOrderDragStart = useCallback(
    (sessionId: string, zone: SessionZone, scope: string) => {
      setDraggingSession({ sessionId, zone, scope });
    },
    [],
  );

  const handleSessionOrderDragOver = useCallback(
    (sessionId: string, zone: SessionZone, scope: string, position: 'before' | 'after') => {
      if (draggingSession && (draggingSession.scope !== scope || draggingSession.zone !== zone)) {
        setSessionDropTarget((prev) => (prev ? null : prev));
        return;
      }
      if (draggingSession && draggingSession.sessionId === sessionId) {
        setSessionDropTarget((prev) => (prev ? null : prev));
        return;
      }
      setSessionDropTarget((prev) =>
        prev && prev.sessionId === sessionId && prev.position === position
          ? prev
          : { sessionId, position },
      );
    },
    [draggingSession],
  );

  const handleSessionOrderDragLeave = useCallback((sessionId: string) => {
    setSessionDropTarget((prev) => (prev && prev.sessionId === sessionId ? null : prev));
  }, []);

  const handleSessionOrderDragEnd = useCallback(() => {
    setDraggingSession(null);
    setSessionDropTarget(null);
  }, []);

  const handleSessionOrderDrop = useCallback(
    (
      rawSourceId: string,
      targetId: string,
      zone: SessionZone,
      scope: string,
      zoneIds: string[],
      position: 'before' | 'after',
    ) => {
      const sourceId = rawSourceId || draggingSession?.sessionId || '';
      const sourceScope = draggingSession?.scope;
      const sourceZone = draggingSession?.zone;
      setDraggingSession(null);
      setSessionDropTarget(null);
      if (!sourceId || sourceId === targetId) return;
      if (sourceScope && sourceScope !== scope) return;
      if (sourceZone && sourceZone !== zone) return;
      // Enforce same-zone invariant against live pinned state as well.
      const liveSourceZone: SessionZone = pinnedOrderMap.has(sourceId) ? 'pinned' : 'normal';
      const liveTargetZone: SessionZone = pinnedOrderMap.has(targetId) ? 'pinned' : 'normal';
      if (liveSourceZone !== zone || liveTargetZone !== zone) return;
      if (!zoneIds.includes(sourceId) || !zoneIds.includes(targetId)) return;

      const withoutSource = zoneIds.filter((id) => id !== sourceId);
      const targetIdx = withoutSource.indexOf(targetId);
      if (targetIdx === -1) return;
      const insertAt = position === 'before' ? targetIdx : targetIdx + 1;
      withoutSource.splice(insertAt, 0, sourceId);

      if (zone === 'pinned') {
        reorderPinned(withoutSource);
      } else {
        reorderSessionOrder(withoutSource);
      }
    },
    [draggingSession, pinnedOrderMap, reorderPinned, reorderSessionOrder],
  );

  const showAgent = agents.size > 1;

  return (
    <div className={styles.acpSessionList}>
      <div className={styles.acpSessionListHeader}>
        <span className={styles.acpSessionListTitle}>{t('sessionList.title')}</span>
        <div className={styles.acpSessionListHeaderBtns}>
          {grouping === 'workspace' && workspaceList.length > 0 && (
            <button
              type="button"
              className={styles.acpSessionListIconBtn}
              onClick={toggleAllWorkspacesCollapsed}
              aria-label={
                allWorkspacesCollapsed
                  ? isZh ? '展开全部工作区' : 'Expand all workspaces'
                  : isZh ? '折叠全部工作区' : 'Collapse all workspaces'
              }
              title={
                allWorkspacesCollapsed
                  ? isZh ? '展开全部工作区' : 'Expand all workspaces'
                  : isZh ? '折叠全部工作区' : 'Collapse all workspaces'
              }
            >
              {allWorkspacesCollapsed ? <ColumnHeightOutlined /> : <VerticalAlignMiddleOutlined />}
            </button>
          )}
          <button
            type="button"
            className={styles.acpSessionListIconBtn}
            onClick={toggleGrouping}
            aria-label={grouping === 'workspace' ? (isZh ? '切换为平铺列表' : 'Switch to flat list') : (isZh ? '按工作区目录分组' : 'Group by workspace')}
            title={grouping === 'workspace' ? (isZh ? '当前：按目录分组（点击切换平铺）' : 'Grouped by workspace (click for flat)') : (isZh ? '当前：平铺列表（点击按目录分组）' : 'Flat list (click to group by workspace)')}
          >
            {grouping === 'workspace' ? <AppstoreOutlined /> : <UnorderedListOutlined />}
          </button>
          <button
            className={styles.acpSessionListNewBtn}
            onClick={handleAddClick}
            aria-label={t('sessionList.addWorkspace')}
            title={t('sessionList.addWorkspace')}
          >
            <PlusOutlined />
          </button>
        </div>
      </div>
      {hasQuickChat && (
        <div className={styles.acpQuickChatEntryWrap}>
          <button
            type="button"
            className={`${styles.acpQuickChatEntry}${
              isQuickChatActive ? ` ${styles.acpQuickChatEntryActive}` : ''
            }`}
            aria-current={isQuickChatActive ? 'page' : undefined}
            draggable={Boolean(quickChatCwd)}
            onDragStart={(e) => {
              if (!quickChatCwd) return;
              const agentId = resolveQuickChatAgentId();
              if (!agentId) return;
              const targetId = prepareQuickChatSession(quickChatCwd, quickChatSegments, agentId);
              e.dataTransfer.setData(SESSION_DRAG_MIME, targetId);
              e.dataTransfer.effectAllowed = 'copyMove';
            }}
            onClick={() => void handleOpenQuickChat()}
            title={
              isZh
                ? '临时会话：长期保留记录，可随时清除远程上下文'
                : 'Quick Chat: persistent scratchpad with context clearing'
            }
          >
            <span
              className={`${styles.acpQuickChatEntryIcon}${
                isQuickChatRunning ? ` ${styles.acpQuickChatEntryIconRunning}` : ''
              }`}
              aria-hidden="true"
            >
              {isQuickChatRunning ? (
                <span className={styles.acpSessionItemSpinner} />
              ) : (
                <ThunderboltOutlined />
              )}
            </span>
            <span className={styles.acpQuickChatEntryLabel}>
              {isZh ? '临时会话' : 'Quick Chat'}
            </span>
            {isQuickChatRunning ? (
              <span className={styles.acpQuickChatEntryStatus}>
                {isZh ? '运行中' : 'Running'}
              </span>
            ) : isQuickChatUnread ? (
              <span
                className={styles.acpQuickChatEntryUnread}
                aria-label={isZh ? '有新回复' : 'Unread reply'}
              />
            ) : null}
          </button>
        </div>
      )}
      <div className={styles.acpSessionListToolbar}>
        <div className={styles.acpSessionListSearchBox}>
          <SearchOutlined className={styles.acpSessionListSearchIcon} />
          <input
            type="text"
            className={styles.acpSessionListSearchInput}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={
              fullTextSearch && searchTranscriptsFn
                ? isZh ? '全文搜索历史对话…' : 'Full-text search history…'
                : isZh ? '模糊搜索标题…' : 'Fuzzy search titles…'
            }
            aria-label={isZh ? '搜索会话' : 'Search sessions'}
          />
          {searchQuery && (
            <button
              type="button"
              className={styles.acpSessionListSearchClear}
              onClick={() => setSearchQuery('')}
              aria-label={isZh ? '清除搜索' : 'Clear search'}
            >
              <CloseOutlined />
            </button>
          )}
          {searchTranscriptsFn && (
            <button
              type="button"
              className={`${styles.acpSessionListSearchModeBtn}${
                fullTextSearch ? ` ${styles.acpSessionListSearchModeBtnActive}` : ''
              }`}
              onClick={() => setFullTextSearch((v) => !v)}
              aria-pressed={fullTextSearch}
              aria-label={
                fullTextSearch
                  ? isZh ? '全文搜索已开启，点击切回标题模糊搜索' : 'Full-text search enabled, click for fuzzy title search'
                  : isZh ? '开启全文搜索（含历史对话内容）' : 'Enable full-text search across conversation history'
              }
              title={
                fullTextSearch
                  ? isZh ? '全文搜索已开启（点击切回标题模糊搜索）' : 'Full-text search ON (click for fuzzy title search)'
                  : isZh ? '开启全文搜索（当前：标题模糊搜索）' : 'Enable full-text search (current: fuzzy title search)'
              }
            >
              <FileSearchOutlined />
            </button>
          )}
        </div>
        {(activeVisibleCount > 0 || activeOnly) && (
          <button
            type="button"
            className={`${styles.acpSessionListActiveBtn}${
              activeOnly ? ` ${styles.acpSessionListActiveBtnActive}` : ''
            }`}
            onClick={() => setActiveOnly((v) => !v)}
            aria-pressed={activeOnly}
            aria-label={
              activeOnly
                ? isZh ? `正在仅显示活动会话 (${activeVisibleCount})，点击显示全部` : `Showing active sessions (${activeVisibleCount}), click to show all`
                : isZh ? `仅显示活动会话 (${activeVisibleCount})` : `Show active sessions (${activeVisibleCount})`
            }
            title={
              activeOnly
                ? isZh ? `仅显示活动中 (${activeVisibleCount})，点击恢复全部` : `Active only (${activeVisibleCount}), click for all`
                : isZh ? `活动中 (${activeVisibleCount})，点击仅看活动会话` : `Active (${activeVisibleCount}), click to filter`
            }
          >
            <span
              className={`${styles.acpSessionListActiveDot}${
                activeVisibleCount > 0 ? ` ${styles.acpSessionListActiveDotLive}` : ''
              }`}
            />
            <span>{activeVisibleCount}</span>
          </button>
        )}
        {(archived.length > 0 || archiveFilter !== 'hide') && (
          <button
            type="button"
            className={`${styles.acpSessionListArchiveBtn}${
              archiveFilter !== 'hide' ? ` ${styles.acpSessionListArchiveBtnActive}` : ''
            }`}
            onClick={cycleArchiveFilter}
            title={
              archiveFilter === 'hide'
                ? isZh ? `显示已归档 (${archived.length})` : `Show archived (${archived.length})`
                : archiveFilter === 'all'
                  ? isZh ? '仅显示已归档' : 'Only archived'
                  : isZh ? '隐藏已归档' : 'Hide archived'
            }
          >
            <InboxOutlined />
            <span>{archived.length}</span>
          </button>
        )}
      </div>
      {fullTextSearch && searchQuery.trim().length >= 2 && searchingTranscripts && (
        <div className={styles.acpSessionSearchStatus}>
          {isZh ? '正在全文检索历史对话…' : 'Searching conversation transcripts…'}
        </div>
      )}
      <div className={styles.acpSessionListItems} role="listbox" aria-label={t('sessionList.title')}>
        {grouping === 'flat' ? (
          flatSessions.length === 0 ? (
            <div className={styles.acpSessionListEmptyState}>
              {activeOnly
                ? isZh ? '当前没有活动中的会话' : 'No active sessions'
                : searchQuery.trim()
                  ? isZh ? '没有匹配的会话' : 'No matching sessions'
                  : t('sessionList.workspaceEmpty')}
            </div>
          ) : (
            flatSessions.map((s) => {
              const agent = agents.get(s.agentId);
              const hit = fullTextSearch && searchQuery.trim() ? transcriptHitMap.get(s.id) : undefined;
              const isPinned = pinnedOrderMap.has(s.id);
              const zone: SessionZone = isPinned ? 'pinned' : 'normal';
              const zoneIds = isPinned ? flatPinnedIds : flatNormalIds;
              const canReorderZone = isPinned ? canReorderFlatPinned : canReorderFlatNormal;
              const canAcceptOrderDrop =
                !draggingSession ||
                (draggingSession.zone === zone &&
                  draggingSession.scope === '__flat__' &&
                  draggingSession.sessionId !== s.id);
              return (
                <SessionItem
                  key={s.id}
                  session={s}
                  isActive={activeSessionId === s.id}
                  isUnread={unreadIds.has(s.id)}
                  onSelect={onSelectSession}
                  agentName={getAgentName(agent ?? undefined)}
                  agentStatus={agent?.status}
                  showAgent={showAgent}
                  workspaceLabel={getWorkspaceName(s.cwd)}
                  searchSnippet={hit?.snippet}
                  customTitle={titles[s.id]}
                  isPinned={isPinned}
                  canReorderZone={canReorderZone}
                  canAcceptOrderDrop={canAcceptOrderDrop}
                  orderDropPosition={
                    sessionDropTarget &&
                    sessionDropTarget.sessionId === s.id &&
                    draggingSession?.sessionId !== s.id
                      ? sessionDropTarget.position
                      : null
                  }
                  onDragStartOrder={(sid) => handleSessionOrderDragStart(sid, zone, '__flat__')}
                  onDragOverOrder={(sid, pos) =>
                    handleSessionOrderDragOver(sid, zone, '__flat__', pos)
                  }
                  onDragLeaveOrder={handleSessionOrderDragLeave}
                  onDropOrder={(sourceId, targetId, pos) =>
                    handleSessionOrderDrop(sourceId, targetId, zone, '__flat__', zoneIds, pos)
                  }
                  onDragEndOrder={handleSessionOrderDragEnd}
                  isArchived={archivedSet.has(s.id)}
                  onTogglePin={() => togglePin(s.id)}
                  onToggleArchive={() => toggleArchive(s.id)}
                  onRename={(nextTitle) => renameSession(s.id, nextTitle)}
                />
              );
            })
          )
        ) : activeOnly && activeVisibleCount === 0 ? (
          <div className={styles.acpSessionListEmptyState}>
            {isZh ? '当前没有活动中的会话' : 'No active sessions'}
          </div>
        ) : (
          workspaceList.map(([cwd, ws]) => (
            <WorkspaceGroup
              key={cwd}
              cwd={cwd}
              workspace={ws}
              isWorkspaceActive={cwd === activeWorkspaceCwd}
              collapsed={collapsedCwds.has(cwd)}
              canDrag={canDragWorkspaces}
              isDragging={draggingWorkspaceCwd === cwd}
              dropPosition={
                workspaceDropTarget && workspaceDropTarget.cwd === cwd && draggingWorkspaceCwd !== cwd
                  ? workspaceDropTarget.position
                  : null
              }
              onToggleCollapsed={() => toggleWorkspaceCollapsed(cwd)}
              onExpand={() => expandWorkspace(cwd)}
              onDragStartWorkspace={handleWorkspaceDragStart}
              onDragOverWorkspace={handleWorkspaceDragOver}
              onDragLeaveWorkspace={handleWorkspaceDragLeave}
              onDropWorkspace={handleWorkspaceDrop}
              onDragEndWorkspace={handleWorkspaceDragEnd}
              onSelectSession={onSelectSession}
              searchQuery={searchQuery}
              fuzzyScoreMap={fuzzyScoreMap}
              fullTextSearch={fullTextSearch}
              activeOnly={activeOnly}
              activeSet={activeSet}
              transcriptHitMap={transcriptHitMap}
              archiveFilter={archiveFilter}
              pinnedOrderMap={pinnedOrderMap}
              orderMap={orderMap}
              draggingSession={draggingSession}
              sessionDropTarget={sessionDropTarget}
              onDragStartSessionOrder={handleSessionOrderDragStart}
              onDragOverSessionOrder={handleSessionOrderDragOver}
              onDragLeaveSessionOrder={handleSessionOrderDragLeave}
              onDropSessionOrder={handleSessionOrderDrop}
              onDragEndSessionOrder={handleSessionOrderDragEnd}
              archivedSet={archivedSet}
              unreadIds={unreadIds}
              customTitles={titles}
              onTogglePin={togglePin}
              onToggleArchive={toggleArchive}
              onRename={renameSession}
            />
          ))
        )}
      </div>
      {readDirectory && (
        <DirectoryPickerModal
          open={dirPickerOpen}
          initialPath={activeWorkspaceCwd ?? (platform.os === 'windows' ? '' : '/')}
          readDirectory={readDirectory}
          createDirectory={platform.fs?.createDirectory}
          onSelect={(dir) => addWorkspace(dir)}
          onClose={() => setDirPickerOpen(false)}
        />
      )}
    </div>
  );
}
