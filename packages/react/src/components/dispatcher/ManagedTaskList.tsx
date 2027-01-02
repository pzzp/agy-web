import React, { useMemo, useState } from 'react';
import {
  BranchesOutlined,
  CheckOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderOutlined,
  InboxOutlined,
  RocketOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { acpStore, sessionStore, type SessionMeta } from '@acp-components/core';
import { useStore } from 'zustand/react';
import { usePlatform, type HostManagedTask } from '../../context/PlatformContext';
import { dispatcherStore, ensureManagedTaskInStore } from '../../hooks/useDispatcher';
import { sessionActivityStore } from '../../hooks/useSessionActivity';
import { useSessions } from '../../hooks/useSessions';
import { showToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n';
import styles from './dispatcher.module.scss';

type TaskFilterMode = 'open' | 'staged' | 'archived' | 'all';

export interface ManagedTaskListProps {
  onSelectSession?: (session: SessionMeta) => void;
}

export function ManagedTaskList({ onSelectSession }: ManagedTaskListProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = usePlatform();
  const { activeSessionId, selectSession } = useSessions();

  const tasks = dispatcherStore((s) => s.tasks);
  const openStagedTask = dispatcherStore((s) => s.openStagedTask);
  const activityBySession = sessionActivityStore((s) => s.bySession);
  const streamingKey = useStore(sessionStore, (s) => {
    let key = '';
    for (const [sid, data] of s.sessions) {
      if (data.isStreaming) key += `${sid},`;
    }
    return key;
  });
  const streamingSessionIds = useMemo(
    () => new Set(streamingKey ? streamingKey.split(',').filter(Boolean) : []),
    [streamingKey],
  );

  const [filter, setFilter] = useState<TaskFilterMode>('open');
  const [query, setQuery] = useState('');
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [copiedTaskId, setCopiedTaskId] = useState<string | null>(null);

  const filteredTasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((task) => {
      if (filter === 'open' && task.status === 'archived') return false;
      if (filter === 'staged' && task.status !== 'staged') return false;
      if (filter === 'archived' && task.status !== 'archived') return false;
      if (!q) return true;
      const hay = [
        task.title,
        task.cwd,
        task.worktree?.branch ?? '',
        ...task.projects.flatMap((p) => [p.name, p.rootPath, p.branch ?? '']),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [tasks, filter, query]);

  const handleOpenTask = (task: HostManagedTask) => {
    if (task.status === 'staged' || !task.sessionId) {
      openStagedTask(task.taskId);
      return;
    }
    const sid = task.sessionId;
    const normCwd = ensureManagedTaskInStore(task) ?? task.cwd;
    void selectSession(sid);
    const meta = acpStore.getState().workspaces.get(normCwd)?.sessions.get(sid);
    if (meta) onSelectSession?.(meta);
  };

  const handleCopyCwd = async (e: React.MouseEvent, task: HostManagedTask) => {
    e.stopPropagation();
    try {
      await platform.clipboard?.writeText(task.cwd);
      setCopiedTaskId(task.taskId);
      setTimeout(() => {
        setCopiedTaskId((cur) => (cur === task.taskId ? null : cur));
      }, 1600);
      showToast({
        kind: 'info',
        message: isZh ? `已复制目录：${task.cwd}` : `Copied cwd: ${task.cwd}`,
      });
    } catch {
      showToast({ kind: 'error', message: isZh ? '复制失败' : 'Copy failed' });
    }
  };

  const commitRename = async (task: HostManagedTask) => {
    const next = renameDraft.trim();
    setEditingTaskId(null);
    if (!next || next === task.title) return;
    try {
      await dispatcherStore.getState().updateTask(task.taskId, { title: next }, platform.dispatcher);
    } catch {
      showToast({ kind: 'error', message: isZh ? '重命名失败' : 'Rename failed' });
    }
  };

  const handleToggleArchive = async (e: React.MouseEvent, task: HostManagedTask) => {
    e.stopPropagation();
    const nextStatus = task.status === 'archived' ? (task.sessionId ? 'active' : 'staged') : 'archived';
    try {
      await dispatcherStore
        .getState()
        .updateTask(
          task.taskId,
          { status: nextStatus, ...(nextStatus !== 'archived' ? { archivedAt: null } : {}) },
          platform.dispatcher,
        );
    } catch {
      showToast({ kind: 'error', message: isZh ? '更新任务状态失败' : 'Failed to update task' });
    }
  };

  const handleDelete = async (e: React.MouseEvent, task: HostManagedTask) => {
    e.stopPropagation();
    try {
      await dispatcherStore
        .getState()
        .deleteTask(task.taskId, { removeWorktree: Boolean(task.worktree) }, platform.dispatcher);
      showToast({ kind: 'info', message: isZh ? '已移除托管任务' : 'Task removed' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (task.worktree && /uncommitted changes/i.test(msg)) {
        const keepDir =
          typeof window !== 'undefined' &&
          window.confirm(
            isZh
              ? '该 Worktree 目录存在未提交改动。点击「确定」将仅移出任务记录并保留目录；点击「取消」保持原状。'
              : 'This worktree has uncommitted changes. Click OK to remove only the task card while keeping the directory on disk.',
          );
        if (keepDir) {
          try {
            await dispatcherStore
              .getState()
              .deleteTask(task.taskId, { removeWorktree: false }, platform.dispatcher);
            showToast({
              kind: 'info',
              message: isZh ? '已移除任务（Worktree 目录已保留）' : 'Task removed (worktree kept)',
            });
            return;
          } catch {
            // Fall through to error toast
          }
        }
      }
      showToast({
        kind: 'error',
        message: msg || (isZh ? '删除失败' : 'Failed to remove task'),
      });
    }
  };

  return (
    <div className={styles.acpDispatcherList} data-managed-tasks-column="true">
      <div className={styles.acpDispatcherListToolbar}>
        <input
          type="text"
          className={styles.acpDispatcherListSearch}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={isZh ? '按标题、项目、分支或目录过滤…' : 'Filter by title, project, branch, cwd…'}
          aria-label={isZh ? '过滤托管任务' : 'Filter managed tasks'}
        />
        <div className={styles.acpDispatcherListFilters}>
          {(
            [
              ['open', isZh ? '活跃' : 'Active'],
              ['staged', isZh ? '待确认' : 'Staged'],
              ['archived', isZh ? '已归档' : 'Archived'],
              ['all', isZh ? '全部' : 'All'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`${styles.acpDispatcherListFilterBtn}${
                filter === id ? ` ${styles.acpDispatcherListFilterBtnActive}` : ''
              }`}
              onClick={() => setFilter(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className={styles.acpDispatcherListItems}>
        {filteredTasks.length === 0 ? (
          <div className={styles.acpDispatcherListEmpty}>
            {isZh
              ? '暂无托管任务。在「总控台」描述需求、路径或 Git 链接后，自动准备的任务会显示在这里。'
              : 'No managed tasks yet. Describe a task, path, or Git URL in the Dispatcher Console to stage one here.'}
          </div>
        ) : (
          filteredTasks.map((task) => {
            const act = task.sessionId ? activityBySession[task.sessionId] : undefined;
            const isRunning = Boolean(
              task.sessionId &&
                (streamingSessionIds.has(task.sessionId) ||
                  act?.activePrompt ||
                  (act?.runningTasks ?? 0) > 0 ||
                  (act?.runningSubagents ?? 0) > 0),
            );
            const isSelected = Boolean(task.sessionId && activeSessionId === task.sessionId);
            const primaryProject = task.projects.find((p) => p.role === 'primary') ?? task.projects[0];
            const refCount = task.projects.filter((p) => p.role === 'reference').length;
            const branch = task.worktree?.branch ?? primaryProject?.branch;

            return (
              <div
                key={task.taskId}
                role="button"
                tabIndex={0}
                data-managed-task-id={task.taskId}
                data-managed-task-status={task.status}
                className={`${styles.acpDispatcherCard}${
                  isSelected ? ` ${styles.acpDispatcherCardActive}` : ''
                }${task.status === 'staged' ? ` ${styles.acpDispatcherCardStaged}` : ''}`}
                onClick={() => handleOpenTask(task)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    handleOpenTask(task);
                  }
                }}
              >
                <div className={styles.acpDispatcherCardTop}>
                  {editingTaskId === task.taskId ? (
                    <input
                      type="text"
                      className={styles.acpDispatcherCardRenameInput}
                      value={renameDraft}
                      autoFocus
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void commitRename(task)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') void commitRename(task);
                        else if (e.key === 'Escape') setEditingTaskId(null);
                      }}
                    />
                  ) : (
                    <span className={styles.acpDispatcherCardTitle} title={task.title}>
                      {task.title}
                    </span>
                  )}
                  <span
                    className={`${styles.acpDispatcherCardStatus} ${
                      task.status === 'staged'
                        ? styles.acpDispatcherCardStatusStaged
                        : task.status === 'archived'
                          ? styles.acpDispatcherCardStatusArchived
                          : isRunning
                            ? styles.acpDispatcherCardStatusRunning
                            : styles.acpDispatcherCardStatusActive
                    }`}
                  >
                    {task.status === 'staged' ? (
                      <>
                        <RocketOutlined /> {isZh ? '待确认' : 'Staged'}
                      </>
                    ) : task.status === 'archived' ? (
                      isZh ? '已归档' : 'Archived'
                    ) : isRunning ? (
                      <>
                        <SyncOutlined spin /> {isZh ? '运行中' : 'Running'}
                      </>
                    ) : (
                      isZh ? '进行中' : 'Active'
                    )}
                  </span>
                </div>

                <div className={styles.acpDispatcherCardMeta}>
                  {primaryProject && (
                    <span className={styles.acpDispatcherCardProject} title={primaryProject.rootPath}>
                      <FolderOutlined />
                      <span>{primaryProject.name}</span>
                      {task.worktree && <span>· Worktree</span>}
                    </span>
                  )}
                  {refCount > 0 && (
                    <span className={styles.acpDispatcherCardProject}>
                      +{refCount} {isZh ? '关联' : 'ref'}
                    </span>
                  )}
                  {branch && (
                    <span className={styles.acpDispatcherCardBranch} title={branch}>
                      <BranchesOutlined />
                      <span>{branch}</span>
                    </span>
                  )}
                </div>

                <div className={styles.acpDispatcherCardCwdRow}>
                  <span className={styles.acpDispatcherCardCwd} title={task.cwd}>
                    {task.cwd}
                  </span>
                  <span className={styles.acpDispatcherCardActions}>
                    <button
                      type="button"
                      className={styles.acpDispatcherIconBtn}
                      onClick={(e) => void handleCopyCwd(e, task)}
                      title={isZh ? '复制目录路径（用于 VS Code 打开审查）' : 'Copy cwd path'}
                      aria-label={isZh ? '复制目录路径' : 'Copy cwd path'}
                    >
                      {copiedTaskId === task.taskId ? <CheckOutlined /> : <CopyOutlined />}
                    </button>
                    <button
                      type="button"
                      className={styles.acpDispatcherIconBtn}
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingTaskId(task.taskId);
                        setRenameDraft(task.title);
                      }}
                      title={isZh ? '重命名任务' : 'Rename task'}
                      aria-label={isZh ? '重命名任务' : 'Rename task'}
                    >
                      <EditOutlined />
                    </button>
                    <button
                      type="button"
                      className={styles.acpDispatcherIconBtn}
                      onClick={(e) => void handleToggleArchive(e, task)}
                      title={
                        task.status === 'archived'
                          ? isZh ? '恢复任务' : 'Restore task'
                          : isZh ? '归档任务' : 'Archive task'
                      }
                      aria-label={task.status === 'archived' ? 'Restore task' : 'Archive task'}
                    >
                      <InboxOutlined />
                    </button>
                    {(task.status === 'staged' || task.status === 'archived') && (
                      <button
                        type="button"
                        className={styles.acpDispatcherIconBtn}
                        onClick={(e) => void handleDelete(e, task)}
                        title={isZh ? '删除任务' : 'Delete task'}
                        aria-label={isZh ? '删除任务' : 'Delete task'}
                      >
                        <DeleteOutlined />
                      </button>
                    )}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
