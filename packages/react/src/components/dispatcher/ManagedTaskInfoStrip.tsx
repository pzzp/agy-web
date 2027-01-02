import React, { useState } from 'react';
import {
  BranchesOutlined,
  CheckOutlined,
  CopyOutlined,
  EditOutlined,
  FolderOutlined,
  InboxOutlined,
} from '@ant-design/icons';
import { acpStore } from '@acp-components/core';
import { usePlatform, type HostManagedTask } from '../../context/PlatformContext';
import { dispatcherStore } from '../../hooks/useDispatcher';
import { showToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n';
import styles from './dispatcher.module.scss';

export interface ManagedTaskInfoStripProps {
  task: HostManagedTask;
}

/**
 * Compact header bar shown at the top of a Dispatcher-managed task session.
 * Surfaces title, exact `cwd` (1-click copy for manual VS Code review), and
 * related project/branch metadata without affecting regular sessions.
 */
export function ManagedTaskInfoStrip({ task }: ManagedTaskInfoStripProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = usePlatform();

  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(task.title);
  const [copied, setCopied] = useState(false);

  const primaryProject = task.projects.find((p) => p.role === 'primary') ?? task.projects[0];
  const refProjects = task.projects.filter((p) => p.role === 'reference');
  const branch = task.worktree?.branch ?? primaryProject?.branch;

  const commitRename = async () => {
    const clean = draftTitle.trim();
    setEditing(false);
    if (!clean || clean === task.title) return;
    try {
      await dispatcherStore.getState().updateTask(task.taskId, { title: clean }, platform.dispatcher);
      if (task.sessionId) {
        acpStore.getState().updateSession(task.sessionId, { title: clean });
      }
    } catch {
      showToast({ kind: 'error', message: isZh ? '重命名失败' : 'Rename failed' });
    }
  };

  const handleCopyCwd = async () => {
    try {
      await platform.clipboard?.writeText(task.cwd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
      showToast({
        kind: 'info',
        message: isZh ? `已复制目录，可在 VS Code 打开：${task.cwd}` : `Copied cwd: ${task.cwd}`,
      });
    } catch {
      showToast({ kind: 'error', message: isZh ? '复制失败' : 'Copy failed' });
    }
  };

  const handleToggleArchive = async () => {
    const nextStatus = task.status === 'archived' ? 'active' : 'archived';
    try {
      await dispatcherStore
        .getState()
        .updateTask(
          task.taskId,
          { status: nextStatus, ...(nextStatus !== 'archived' ? { archivedAt: null } : {}) },
          platform.dispatcher,
        );
      showToast({
        kind: 'info',
        message:
          nextStatus === 'archived'
            ? isZh ? '已归档任务' : 'Task archived'
            : isZh ? '已恢复任务' : 'Task restored',
      });
    } catch {
      showToast({ kind: 'error', message: isZh ? '更新状态失败' : 'Failed to update status' });
    }
  };

  return (
    <div className={styles.acpTaskInfoStrip} data-managed-task-strip={task.taskId}>
      <div className={styles.acpTaskInfoStripTitleGroup}>
        {editing ? (
          <input
            type="text"
            className={styles.acpDispatcherCardRenameInput}
            value={draftTitle}
            autoFocus
            onChange={(e) => setDraftTitle(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void commitRename();
              else if (e.key === 'Escape') setEditing(false);
            }}
          />
        ) : (
          <>
            <span className={styles.acpTaskInfoStripTitle} title={task.title}>
              {task.title}
            </span>
            <button
              type="button"
              className={styles.acpDispatcherIconBtn}
              onClick={() => {
                setDraftTitle(task.title);
                setEditing(true);
              }}
              title={isZh ? '修改任务标题' : 'Rename task'}
              aria-label={isZh ? '修改任务标题' : 'Rename task'}
            >
              <EditOutlined />
            </button>
          </>
        )}
      </div>

      {primaryProject && (
        <span className={styles.acpDispatcherCardProject} title={primaryProject.rootPath}>
          <FolderOutlined />
          <span>{primaryProject.name}</span>
          {task.worktree && <span>· Worktree</span>}
        </span>
      )}
      {refProjects.map((ref, i) => (
        <span key={`${ref.rootPath}-${i}`} className={styles.acpDispatcherCardProject} title={ref.rootPath}>
          <FolderOutlined />
          <span>
            {ref.name} ({isZh ? '参考' : 'ref'})
          </span>
        </span>
      ))}
      {branch && (
        <span className={styles.acpDispatcherCardBranch} title={branch}>
          <BranchesOutlined />
          <span>{branch}</span>
        </span>
      )}

      <div className={styles.acpTaskInfoStripCwdWrap} title={task.cwd}>
        <span className={styles.acpTaskInfoStripCwd}>{task.cwd}</span>
        <button
          type="button"
          className={styles.acpTaskInfoStripCopyBtn}
          onClick={() => void handleCopyCwd()}
          title={isZh ? '复制目录路径用于 VS Code 审查' : 'Copy directory path'}
        >
          {copied ? <CheckOutlined /> : <CopyOutlined />}
          <span>{copied ? (isZh ? '已复制' : 'Copied') : isZh ? '复制路径' : 'Copy'}</span>
        </button>
      </div>

      <span className={styles.acpTaskInfoStripSpacer} />

      <button
        type="button"
        className={styles.acpDispatcherListFilterBtn}
        onClick={() => void handleToggleArchive()}
      >
        <InboxOutlined />{' '}
        {task.status === 'archived'
          ? isZh ? '取消归档' : 'Unarchive'
          : isZh ? '归档' : 'Archive'}
      </button>
    </div>
  );
}
