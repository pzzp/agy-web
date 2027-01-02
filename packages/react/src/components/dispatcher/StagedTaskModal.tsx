import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BranchesOutlined,
  CheckOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  FolderOutlined,
  RocketOutlined,
} from '@ant-design/icons';
import {
  acpStore,
  createSession as coreCreateSession,
  probeAgentConfigOptions,
  RequestError,
  sendPrompt,
  sessionStore,
  setSessionConfigOption,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOptions,
  type SessionId,
} from '@acp-components/core';
import { useAcpContext } from '../../context/AcpContext';
import { usePlatform } from '../../context/PlatformContext';
import { useAcpStore } from '../../hooks/useAcpStore';
import {
  dispatcherStore,
  ensureManagedTaskInStore,
  resolveDispatcherAgentId,
} from '../../hooks/useDispatcher';
import { useSessions } from '../../hooks/useSessions';
import { showToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n';
import { Select, type SelectOption, type SelectOptionGroup } from '../select';
import { buildWebSystemPromptAppend } from '../../utils/webSystemPrompt';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import styles from './dispatcher.module.scss';

function isGroupedOptions(
  options: SessionConfigSelectOptions,
): options is SessionConfigSelectGroup[] {
  return options.length > 0 && 'options' in options[0];
}

function mapConfigOptions(
  options: SessionConfigSelectOptions,
): (SelectOption | SelectOptionGroup)[] {
  if (isGroupedOptions(options)) {
    return options.map((g) => ({
      label: g.name,
      options: g.options.map((o) => ({ value: o.value, label: o.name })),
    }));
  }
  return options.map((o) => ({ value: o.value, label: o.name }));
}

function findSelectByCategory(
  options: SessionConfigOption[],
  category: string,
): Extract<SessionConfigOption, { type: 'select' }> | undefined {
  return options.find(
    (o): o is Extract<SessionConfigOption, { type: 'select' }> =>
      o.type === 'select' && (o.category === category || o.id === category),
  );
}

export interface StagedTaskModalProps {
  onStarted?: (sessionId: SessionId) => void;
}

export function StagedTaskModal({ onStarted }: StagedTaskModalProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = usePlatform();
  const { getClient } = useAcpContext();
  const { setActiveSession } = useSessions();

  const activeStagedTaskId = dispatcherStore((s) => s.activeStagedTaskId);
  const tasks = dispatcherStore((s) => s.tasks);
  const openStagedTask = dispatcherStore((s) => s.openStagedTask);
  const agents = useAcpStore((s) => s.agents);

  const task = useMemo(
    () =>
      activeStagedTaskId
        ? tasks.find((t) => t.taskId === activeStagedTaskId && t.status === 'staged') ?? null
        : null,
    [activeStagedTaskId, tasks],
  );

  const agentId = resolveDispatcherAgentId();
  const agent = agentId ? agents.get(agentId) : undefined;

  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [workspaceContext, setWorkspaceContext] = useState('');
  const [showContextEditor, setShowContextEditor] = useState(false);
  const [configOverrides, setConfigOverrides] = useState<Record<string, string>>({});
  const [launching, setLaunching] = useState(false);
  const launchingRef = useRef(false);
  const [copiedCwd, setCopiedCwd] = useState(false);
  const loadedTaskIdRef = useRef<string | null>(null);

  // Sync form fields ONLY when switching to a different staged taskId so
  // background SSE refreshes never overwrite in-progress edits or model choices.
  const currentTaskId = task?.taskId ?? null;
  useEffect(() => {
    if (!task || !currentTaskId) {
      loadedTaskIdRef.current = null;
      return;
    }
    if (loadedTaskIdRef.current === currentTaskId) return;
    loadedTaskIdRef.current = currentTaskId;
    setTitle(task.title);
    setPrompt(task.initialPrompt);
    setWorkspaceContext(task.workspaceContext);
    setShowContextEditor(false);
    setConfigOverrides({});
    launchingRef.current = false;
    setLaunching(false);
  }, [currentTaskId, task]);

  // Dismiss on Escape when not mid-launch
  useEffect(() => {
    if (!currentTaskId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !launchingRef.current) {
        e.preventDefault();
        openStagedTask(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentTaskId, openStagedTask]);

  // Probe live agent configOptions (model / thought_level / mode) if not cached yet
  const taskCwd = task?.cwd ?? '';
  const agentStatus = agent?.status;
  const hasCachedConfig = Boolean(agent?.configOptions && agent.configOptions.length > 0);
  useEffect(() => {
    if (!currentTaskId || !taskCwd || !agentId || agentStatus !== 'connected' || hasCachedConfig) {
      return;
    }
    const client = getClient(agentId);
    if (!client) return;
    void probeAgentConfigOptions(client, agentId, taskCwd).catch(() => {});
  }, [currentTaskId, taskCwd, agentId, agentStatus, hasCachedConfig, getClient]);

  if (!task) return null;

  const configOptions = agent?.configOptions ?? [];
  const modelOpt = findSelectByCategory(configOptions, 'model');
  const thoughtOpt =
    findSelectByCategory(configOptions, 'thought_level') ??
    findSelectByCategory(configOptions, 'reasoning_effort');
  const modeOpt = findSelectByCategory(configOptions, 'mode');

  const effectiveModel = (modelOpt && (configOverrides[modelOpt.id] ?? modelOpt.currentValue)) || '';
  const effectiveThought =
    (thoughtOpt && (configOverrides[thoughtOpt.id] ?? thoughtOpt.currentValue)) || '';
  const effectiveMode = (modeOpt && (configOverrides[modeOpt.id] ?? modeOpt.currentValue)) || '';

  const tierLabel =
    task.recommendedTier === 'fast'
      ? isZh ? '建议档位：轻量快速' : 'Suggested: Fast'
      : task.recommendedTier === 'deep'
        ? isZh ? '建议档位：高阶深度' : 'Suggested: Deep'
        : task.recommendedTier === 'balanced'
          ? isZh ? '建议档位：标准均衡' : 'Suggested: Balanced'
          : null;

  const handleCopyCwd = async () => {
    try {
      await platform.clipboard?.writeText(task.cwd);
      setCopiedCwd(true);
      setTimeout(() => setCopiedCwd(false), 1600);
    } catch {}
  };

  const handleDiscard = async () => {
    try {
      await dispatcherStore
        .getState()
        .deleteTask(task.taskId, { removeWorktree: Boolean(task.worktree) }, platform.dispatcher);
      showToast({ kind: 'info', message: isZh ? '已丢弃预发送任务' : 'Staged task discarded' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (task.worktree && /uncommitted changes/i.test(msg)) {
        const keepDir =
          typeof window !== 'undefined' &&
          window.confirm(
            isZh
              ? '该 Worktree 目录存在未提交改动。点击「确定」将仅移出任务卡片并保留目录；点击「取消」保持原状。'
              : 'This worktree has uncommitted changes. Click OK to discard only the task card while keeping the directory on disk.',
          );
        if (keepDir) {
          try {
            await dispatcherStore
              .getState()
              .deleteTask(task.taskId, { removeWorktree: false }, platform.dispatcher);
            showToast({
              kind: 'info',
              message: isZh ? '已移出任务（Worktree 目录已保留）' : 'Task discarded (worktree kept)',
            });
            return;
          } catch {
            // Fall through to error toast
          }
        }
      }
      showToast({
        kind: 'error',
        message: msg || (isZh ? '丢弃失败' : 'Failed to discard'),
      });
    }
  };

  const handleLaunch = async () => {
    if (launchingRef.current) return;
    const cleanPrompt = prompt.trim();
    const cleanTitle = title.trim() || task.title;
    if (!cleanPrompt || !agentId) return;
    const client = getClient(agentId);
    if (!client) {
      showToast({ kind: 'error', message: isZh ? 'Agent 尚未连接' : 'Agent is not connected' });
      return;
    }

    launchingRef.current = true;
    setLaunching(true);
    let createdRealId: SessionId | null = null;
    try {
      const targetCwd = ensureManagedTaskInStore(task, agentId) ?? task.cwd;

      const uiState = workbenchUiStore.getState();
      const baseAppend = buildWebSystemPromptAppend(
        uiState.webRichPromptEnabled,
        uiState.webCustomPrompt,
      );
      const cleanCtx = workspaceContext.trim();
      const combinedAppend = [baseAppend, cleanCtx].filter(Boolean).join('\n\n') || undefined;

      let realId: SessionId;
      try {
        realId = await coreCreateSession(
          client,
          agentId,
          targetCwd,
          combinedAppend ? { systemPromptAppend: combinedAppend } : undefined,
        );
      } catch (err) {
        if (err instanceof RequestError && err.code === -32000) {
          acpStore.getState().setAuthRequired(agentId);
        }
        throw err;
      }
      createdRealId = realId;

      const toApply: Array<[string, string]> = [];
      if (modelOpt && effectiveModel) toApply.push([modelOpt.id, effectiveModel]);
      if (thoughtOpt && effectiveThought) toApply.push([thoughtOpt.id, effectiveThought]);
      if (modeOpt && effectiveMode) toApply.push([modeOpt.id, effectiveMode]);
      for (const [cfgId, cfgVal] of toApply) {
        try {
          await setSessionConfigOption(client, realId, cfgId, cfgVal);
        } catch {
          // Non-fatal: proceed with active default
        }
      }

      await dispatcherStore.getState().updateTask(
        task.taskId,
        {
          status: 'active',
          sessionId: realId,
          title: cleanTitle,
          initialPrompt: cleanPrompt,
          workspaceContext: cleanCtx,
          startedAt: new Date().toISOString(),
        },
        platform.dispatcher,
      );
      acpStore.getState().updateSession(realId, { title: cleanTitle });
      setActiveSession(realId);
      openStagedTask(null);
      onStarted?.(realId);

      // Fire initial prompt immediately into the newly created worker session
      void sendPrompt(client, realId, [{ type: 'text', text: cleanPrompt }]).catch((err) => {
        showToast({
          kind: 'error',
          message:
            err instanceof Error
              ? err.message
              : isZh ? '发送初始提示词失败' : 'Failed to send initial prompt',
        });
      });
    } catch (err) {
      // Roll back locally registered session if updateTask failed so it never leaks as an orphan
      if (createdRealId) {
        acpStore.getState().removeSession(createdRealId);
        sessionStore.getState().removeSession(createdRealId);
      }
      showToast({
        kind: 'error',
        message:
          err instanceof Error
            ? err.message
            : isZh ? '启动任务失败' : 'Failed to start task',
      });
    } finally {
      launchingRef.current = false;
      setLaunching(false);
    }
  };

  return (
    <div
      className={styles.acpStagedBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? '确认启动托管任务' : 'Confirm Staged Task'}
      onClick={(e) => {
        if (e.target === e.currentTarget && !launching) openStagedTask(null);
      }}
    >
      <div className={styles.acpStagedDialog}>
        <div className={styles.acpStagedHeader}>
          <div className={styles.acpStagedHeaderTitleWrap}>
            <div className={styles.acpStagedHeaderEyebrow}>
              <RocketOutlined />
              <span>{isZh ? '总控台已备好工作空间 · 确认模型后开始' : 'Workspace prepared · Confirm model to launch'}</span>
              {tierLabel && <span className={styles.acpStagedTierHint}>{tierLabel}</span>}
            </div>
            <input
              type="text"
              className={styles.acpStagedHeaderTitleInput}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-label={isZh ? '任务标题' : 'Task title'}
            />
          </div>
          <button
            type="button"
            className={styles.acpDispatcherIconBtn}
            onClick={() => !launching && openStagedTask(null)}
            aria-label={isZh ? '关闭' : 'Close'}
          >
            <CloseOutlined />
          </button>
        </div>

        <div className={styles.acpStagedBody}>
          <div className={styles.acpStagedInfoCard}>
            <div className={styles.acpStagedInfoRow}>
              <span className={styles.acpStagedInfoLabel}>{isZh ? '工作目录' : 'Directory'}</span>
              <div className={styles.acpStagedInfoValue}>
                <code className={styles.acpStagedCwdCode} title={task.cwd}>
                  {task.cwd}
                </code>
                <button
                  type="button"
                  className={styles.acpDispatcherIconBtn}
                  onClick={() => void handleCopyCwd()}
                  title={isZh ? '复制工作目录（用于手动 VS Code 打开）' : 'Copy cwd path'}
                >
                  {copiedCwd ? <CheckOutlined /> : <CopyOutlined />}
                </button>
              </div>
            </div>

            <div className={styles.acpStagedInfoRow}>
              <span className={styles.acpStagedInfoLabel}>{isZh ? '相关项目' : 'Projects'}</span>
              <div className={styles.acpStagedInfoValue}>
                {task.projects.map((p, idx) => (
                  <span
                    key={`${p.rootPath}-${idx}`}
                    className={styles.acpDispatcherCardProject}
                    title={p.rootPath}
                  >
                    <FolderOutlined />
                    <span>{p.name}</span>
                    {p.role === 'reference' && <span>({isZh ? '参考' : 'ref'})</span>}
                    {p.isWorktree && <span>· Worktree</span>}
                  </span>
                ))}
                {task.worktree?.branch && (
                  <span className={styles.acpDispatcherCardBranch}>
                    <BranchesOutlined />
                    <span>{task.worktree.branch}</span>
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className={styles.acpStagedField}>
            <div className={styles.acpStagedFieldLabel}>
              <span>{isZh ? '初始提示词（预发送，可编辑）' : 'Initial Prompt (Pre-flight, editable)'}</span>
            </div>
            <textarea
              className={styles.acpStagedTextarea}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
            />
          </div>

          <div className={styles.acpStagedField}>
            <div className={styles.acpStagedFieldLabel}>
              <span>{isZh ? '工作区环境说明（附带给任务 Agent）' : 'Workspace Environment Context'}</span>
              <button
                type="button"
                className={styles.acpDispatcherListFilterBtn}
                onClick={() => setShowContextEditor((v) => !v)}
              >
                {showContextEditor
                  ? isZh ? '收起' : 'Hide'
                  : isZh ? '查看 / 编辑' : 'View / Edit'}
              </button>
            </div>
            {showContextEditor && (
              <textarea
                className={`${styles.acpStagedTextarea} ${styles.acpStagedTextareaMono}`}
                value={workspaceContext}
                onChange={(e) => setWorkspaceContext(e.target.value)}
              />
            )}
          </div>

          {(modelOpt || thoughtOpt || modeOpt) && (
            <div className={styles.acpStagedConfigRow}>
              {modelOpt && (
                <div className={styles.acpStagedConfigItem}>
                  <span className={styles.acpStagedConfigLabel}>{isZh ? '模型' : 'Model'}</span>
                  <Select
                    value={effectiveModel}
                    options={mapConfigOptions(modelOpt.options)}
                    onChange={(v) => setConfigOverrides((prev) => ({ ...prev, [modelOpt.id]: v }))}
                    aria-label={isZh ? '选择模型' : 'Select model'}
                  />
                </div>
              )}
              {thoughtOpt && (
                <div className={styles.acpStagedConfigItem}>
                  <span className={styles.acpStagedConfigLabel}>
                    {isZh ? '思考强度' : 'Thinking Level'}
                  </span>
                  <Select
                    value={effectiveThought}
                    options={mapConfigOptions(thoughtOpt.options)}
                    onChange={(v) => setConfigOverrides((prev) => ({ ...prev, [thoughtOpt.id]: v }))}
                    aria-label={isZh ? '选择思考强度' : 'Select thinking level'}
                  />
                </div>
              )}
              {modeOpt && (
                <div className={styles.acpStagedConfigItem}>
                  <span className={styles.acpStagedConfigLabel}>{isZh ? '模式' : 'Mode'}</span>
                  <Select
                    value={effectiveMode}
                    options={mapConfigOptions(modeOpt.options)}
                    onChange={(v) => setConfigOverrides((prev) => ({ ...prev, [modeOpt.id]: v }))}
                    aria-label={isZh ? '选择模式' : 'Select mode'}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        <div className={styles.acpStagedFooter}>
          <button
            type="button"
            className={`${styles.acpStagedBtn} ${styles.acpStagedBtnDanger}`}
            disabled={launching}
            onClick={() => void handleDiscard()}
          >
            <DeleteOutlined />
            <span>{isZh ? '丢弃' : 'Discard'}</span>
          </button>
          <div className={styles.acpStagedFooterRight}>
            <button
              type="button"
              className={styles.acpStagedBtn}
              disabled={launching}
              onClick={() => openStagedTask(null)}
            >
              {isZh ? '稍后再发' : 'Later'}
            </button>
            <button
              type="button"
              className={`${styles.acpStagedBtn} ${styles.acpStagedBtnPrimary}`}
              disabled={launching || !prompt.trim() || !agentId}
              onClick={() => void handleLaunch()}
            >
              <RocketOutlined />
              <span>
                {launching
                  ? isZh ? '正在启动…' : 'Starting…'
                  : isZh ? '确认并开始任务' : 'Confirm & Start'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
