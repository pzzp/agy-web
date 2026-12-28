import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckOutlined,
  CloseOutlined,
  CopyOutlined,
  DeleteOutlined,
  ExportOutlined,
  LinkOutlined,
  PictureOutlined,
  ShareAltOutlined,
} from '@ant-design/icons';
import {
  acpStore,
  fetchHistoricalRounds,
  sessionStore,
  type Message,
  type SessionId,
} from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import {
  PlatformContext,
  type HostSessionShareSummary,
} from '../../context/PlatformContext';
import { useI18n } from '../../i18n';
import { showToast } from '../../hooks/useToast';
import { getCachedRounds, putCachedRounds } from '../../utils/sessionCache';
import {
  buildPublicShareUrl,
  buildSharedMessages,
  collectDefaultSelectedIds,
  extractShareRounds,
  type ShareCandidateItem,
} from '../../utils/shareSession';
import styles from './share-session-modal.module.scss';

export interface ShareSessionModalProps {
  open: boolean;
  sessionId: SessionId;
  sessionTitle?: string | null;
  onClose: () => void;
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

export function ShareSessionModal({
  open,
  sessionId,
  sessionTitle,
  onClose,
}: ShareSessionModalProps) {
  const platform = useContext(PlatformContext);
  const acpCtx = useContext(AcpContext);
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;

  const [activeTab, setActiveTab] = useState<'create' | 'list'>('create');
  const [title, setTitle] = useState('');
  const [allMessages, setAllMessages] = useState<Message[]>([]);
  const [loadingFullHistory, setLoadingFullHistory] = useState(false);
  const [includeThought, setIncludeThought] = useState(false);
  const [includeTools, setIncludeTools] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [creating, setCreating] = useState(false);
  const [createdShare, setCreatedShare] = useState<HostSessionShareSummary | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [existingShares, setExistingShares] = useState<HostSessionShareSummary[]>([]);
  const [loadingShares, setLoadingShares] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const lastClickedIdRef = useRef<string | null>(null);

  const rounds = useMemo(() => extractShareRounds(allMessages), [allMessages]);

  const flatSelectableIds = useMemo(() => {
    const ids: string[] = [];
    for (const r of rounds) {
      if (r.userItem) ids.push(r.userItem.id);
      if (r.assistantItem) {
        const usable =
          r.assistantItem.hasPrimaryOutput ||
          (includeThought && r.assistantItem.thought.length > 0) ||
          (includeTools && r.assistantItem.toolSummaries.length > 0);
        if (usable) ids.push(r.assistantItem.id);
      }
    }
    return ids;
  }, [rounds, includeThought, includeTools]);

  // Reset and load full session rounds + existing shares whenever modal opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    setActiveTab('create');
    setTitle((sessionTitle || '').trim() || (isZh ? '共享会话' : 'Shared Conversation'));
    setIncludeThought(false);
    setIncludeTools(false);
    setCreatedShare(null);
    setCopiedId(null);
    lastClickedIdRef.current = null;

    const sess = sessionStore.getState().sessions.get(sessionId);
    const liveMessages = sess?.messages ?? [];
    const loadedFromRound = sess?.loadedFromRound ?? 0;

    setAllMessages(liveMessages);
    setSelectedIds(collectDefaultSelectedIds(extractShareRounds(liveMessages)));

    // Load any earlier windowed rounds without mutating live chat scroll position.
    if (loadedFromRound > 0) {
      setLoadingFullHistory(true);
      void (async () => {
        try {
          const wanted: number[] = [];
          for (let i = 0; i < loadedFromRound; i++) wanted.push(i);
          const cached = await getCachedRounds(sessionId, wanted);
          const missing = wanted.filter((idx) => !cached.has(idx));

          if (missing.length > 0 && acpCtx) {
            let agentId: string | undefined;
            for (const ws of acpStore.getState().workspaces.values()) {
              const meta = ws.sessions.get(sessionId);
              if (meta) {
                agentId = meta.agentId;
                break;
              }
            }
            const client = agentId ? acpCtx.getClient(agentId) : null;
            if (client) {
              const fetched = await fetchHistoricalRounds(client, sessionId, missing);
              for (const [idx, msgs] of fetched) {
                cached.set(idx, msgs);
              }
              if (fetched.size > 0) {
                void putCachedRounds(
                  sessionId,
                  Array.from(fetched.entries(), ([index, messages]) => ({ index, messages })),
                );
              }
            }
          }

          if (cancelled) return;
          const prepended: Message[] = [];
          for (const idx of wanted) {
            const msgs = cached.get(idx);
            if (msgs) prepended.push(...msgs);
          }
          const latestLive = sessionStore.getState().sessions.get(sessionId)?.messages ?? liveMessages;
          const combined = [...prepended, ...latestLive];
          setAllMessages(combined);
          setSelectedIds(collectDefaultSelectedIds(extractShareRounds(combined)));
        } catch {
          // Non-fatal: fall back to already-loaded messages
        } finally {
          if (!cancelled) setLoadingFullHistory(false);
        }
      })();
    } else {
      setLoadingFullHistory(false);
    }

    if (platform?.shares) {
      setLoadingShares(true);
      void platform.shares
        .list(sessionId)
        .then((list) => {
          if (!cancelled) setExistingShares(list);
        })
        .catch(() => {
          if (!cancelled) setExistingShares([]);
        })
        .finally(() => {
          if (!cancelled) setLoadingShares(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [open, sessionId, sessionTitle, isZh, acpCtx, platform]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleToggleItem = useCallback(
    (itemId: string, shiftKey: boolean) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        const shouldSelect = !next.has(itemId);
        if (shiftKey && lastClickedIdRef.current) {
          const from = flatSelectableIds.indexOf(lastClickedIdRef.current);
          const to = flatSelectableIds.indexOf(itemId);
          if (from !== -1 && to !== -1) {
            const [lo, hi] = from < to ? [from, to] : [to, from];
            for (let i = lo; i <= hi; i++) {
              if (shouldSelect) next.add(flatSelectableIds[i]);
              else next.delete(flatSelectableIds[i]);
            }
            lastClickedIdRef.current = itemId;
            return next;
          }
        }
        if (shouldSelect) next.add(itemId);
        else next.delete(itemId);
        lastClickedIdRef.current = itemId;
        return next;
      });
    },
    [flatSelectableIds],
  );

  const handleToggleRound = useCallback(
    (userItem: ShareCandidateItem | null, assistantItem: ShareCandidateItem | null) => {
      const roundIds: string[] = [];
      if (userItem) roundIds.push(userItem.id);
      if (assistantItem) {
        const usable =
          assistantItem.hasPrimaryOutput ||
          (includeThought && assistantItem.thought.length > 0) ||
          (includeTools && assistantItem.toolSummaries.length > 0);
        if (usable) roundIds.push(assistantItem.id);
      }
      if (roundIds.length === 0) return;
      setSelectedIds((prev) => {
        const next = new Set(prev);
        const allChecked = roundIds.every((id) => next.has(id));
        for (const id of roundIds) {
          if (allChecked) next.delete(id);
          else next.add(id);
        }
        return next;
      });
    },
    [includeThought, includeTools],
  );

  const handleSelectAll = useCallback(() => {
    setSelectedIds(collectDefaultSelectedIds(rounds, { includeThought, includeTools }));
  }, [rounds, includeThought, includeTools]);

  const handleSelectAssistantOnly = useCallback(() => {
    setSelectedIds(
      collectDefaultSelectedIds(rounds, { includeThought, includeTools, assistantOnly: true }),
    );
  }, [rounds, includeThought, includeTools]);

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const copyShareLink = useCallback(
    async (shareId: string) => {
      const url = buildPublicShareUrl(shareId);
      try {
        if (platform?.clipboard?.writeText) {
          await platform.clipboard.writeText(url);
        } else {
          await navigator.clipboard.writeText(url);
        }
        setCopiedId(shareId);
        showToast({ kind: 'success', message: isZh ? '分享链接已复制' : 'Share link copied' });
        window.setTimeout(() => {
          setCopiedId((cur) => (cur === shareId ? null : cur));
        }, 2000);
      } catch {
        showToast({ kind: 'error', message: isZh ? '复制失败，请手动复制' : 'Copy failed' });
      }
    },
    [platform, isZh],
  );

  const selectedPayloadMessages = useMemo(
    () => buildSharedMessages(rounds, selectedIds, { includeThought, includeTools }),
    [rounds, selectedIds, includeThought, includeTools],
  );

  const handleCreateShare = useCallback(async () => {
    if (!platform?.shares || creating || selectedPayloadMessages.length === 0) return;
    setCreating(true);
    try {
      const summary = await platform.shares.create({
        sessionId,
        title: title.trim() || (isZh ? '共享会话' : 'Shared Conversation'),
        messages: selectedPayloadMessages,
      });
      setCreatedShare(summary);
      setExistingShares((prev) => [summary, ...prev.filter((s) => s.shareId !== summary.shareId)]);
      void copyShareLink(summary.shareId);
    } catch (err) {
      showToast({
        kind: 'error',
        message: err instanceof Error ? err.message : isZh ? '创建分享失败' : 'Failed to create share',
      });
    } finally {
      setCreating(false);
    }
  }, [platform, creating, selectedPayloadMessages, sessionId, title, isZh, copyShareLink]);

  const handleDeleteShare = useCallback(
    async (shareId: string) => {
      if (!platform?.shares || deletingId) return;
      setDeletingId(shareId);
      try {
        await platform.shares.remove(shareId);
        setExistingShares((prev) => prev.filter((s) => s.shareId !== shareId));
        setCreatedShare((cur) => (cur?.shareId === shareId ? null : cur));
        showToast({ kind: 'info', message: isZh ? '已撤销该分享链接' : 'Share link revoked' });
      } catch (err) {
        showToast({
          kind: 'error',
          message: err instanceof Error ? err.message : isZh ? '删除失败' : 'Delete failed',
        });
      } finally {
        setDeletingId(null);
      }
    },
    [platform, deletingId, isZh],
  );

  if (!open) return null;

  const createdUrl = createdShare ? buildPublicShareUrl(createdShare.shareId) : '';

  return (
    <div
      className={styles.acpShareBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? '分享当前会话' : 'Share conversation'}
      onClick={onClose}
    >
      <div className={styles.acpShareModal} onClick={(e) => e.stopPropagation()}>
        <div className={styles.acpShareHeader}>
          <div className={styles.acpShareTitleRow}>
            <ShareAltOutlined />
            <span>{isZh ? '分享当前会话' : 'Share Conversation'}</span>
          </div>
          <div className={styles.acpShareTabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'create'}
              className={`${styles.acpShareTab}${activeTab === 'create' ? ` ${styles.acpShareTabActive}` : ''}`}
              onClick={() => setActiveTab('create')}
            >
              {isZh ? '选择消息创建' : 'Create Share'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'list'}
              className={`${styles.acpShareTab}${activeTab === 'list' ? ` ${styles.acpShareTabActive}` : ''}`}
              onClick={() => setActiveTab('list')}
            >
              {isZh
                ? `已分享链接 (${existingShares.length})`
                : `Shared Links (${existingShares.length})`}
            </button>
          </div>
          <button
            type="button"
            className={styles.acpShareCloseBtn}
            onClick={onClose}
            aria-label={isZh ? '关闭' : 'Close'}
          >
            <CloseOutlined />
          </button>
        </div>

        {activeTab === 'create' ? (
          <>
            <div className={styles.acpShareControls}>
              <input
                type="text"
                className={styles.acpShareTitleInput}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={isZh ? '分享页面标题' : 'Share title'}
                aria-label={isZh ? '分享标题' : 'Share title'}
              />
              <div className={styles.acpShareToolbar}>
                <div className={styles.acpShareQuickBtns}>
                  <button
                    type="button"
                    className={styles.acpShareChipBtn}
                    onClick={handleSelectAll}
                  >
                    {isZh ? '全选' : 'Select All'}
                  </button>
                  <button
                    type="button"
                    className={styles.acpShareChipBtn}
                    onClick={handleSelectAssistantOnly}
                  >
                    {isZh ? '仅模型输出' : 'Model Output Only'}
                  </button>
                  <button
                    type="button"
                    className={styles.acpShareChipBtn}
                    onClick={handleClearSelection}
                  >
                    {isZh ? '清空' : 'Clear'}
                  </button>
                </div>
                <div className={styles.acpShareOptions}>
                  <label className={styles.acpShareOptionLabel}>
                    <input
                      type="checkbox"
                      checked={includeThought}
                      onChange={(e) => setIncludeThought(e.target.checked)}
                    />
                    <span>{isZh ? '包含思考过程' : 'Include thinking'}</span>
                  </label>
                  <label className={styles.acpShareOptionLabel}>
                    <input
                      type="checkbox"
                      checked={includeTools}
                      onChange={(e) => setIncludeTools(e.target.checked)}
                    />
                    <span>{isZh ? '包含工具摘要' : 'Include tools'}</span>
                  </label>
                </div>
              </div>
              <div className={styles.acpShareHint}>
                {loadingFullHistory
                  ? isZh
                    ? '正在补拉更早的历史轮次…'
                    : 'Loading earlier conversation rounds…'
                  : isZh
                    ? '默认忽略工具调用与思考过程，仅锁定选中内容（本机绝对路径将自动脱敏为文件名）。按住 Shift 可连续勾选。'
                    : 'Tool calls and thinking are excluded by default. Snapshot is locked at creation and local file paths are sanitized. Hold Shift to select a range.'}
              </div>
            </div>

            {createdShare && (
              <div className={styles.acpShareSuccessBox}>
                <div className={styles.acpShareSuccessHead}>
                  <LinkOutlined />
                  <span>{isZh ? '只读分享链接已生成（免认证可查看）' : 'Read-only share link created'}</span>
                </div>
                <div className={styles.acpShareUrlRow}>
                  <input
                    type="text"
                    readOnly
                    className={styles.acpShareUrlInput}
                    value={createdUrl}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className={styles.acpSharePrimaryBtn}
                    onClick={() => void copyShareLink(createdShare.shareId)}
                  >
                    {copiedId === createdShare.shareId ? <CheckOutlined /> : <CopyOutlined />}
                    <span>
                      {copiedId === createdShare.shareId
                        ? isZh
                          ? '已复制'
                          : 'Copied'
                        : isZh
                          ? '复制链接'
                          : 'Copy'}
                    </span>
                  </button>
                  <a
                    href={createdUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.acpShareLinkBtn}
                    title={isZh ? '新标签页预览' : 'Open preview'}
                  >
                    <ExportOutlined />
                  </a>
                </div>
              </div>
            )}

            <div className={styles.acpShareList}>
              {rounds.length === 0 ? (
                <div className={styles.acpShareEmpty}>
                  {isZh ? '当前会话暂无可分享的消息' : 'No messages available to share'}
                </div>
              ) : (
                rounds.map((round) => {
                  const assistantUsable = Boolean(
                    round.assistantItem &&
                      (round.assistantItem.hasPrimaryOutput ||
                        (includeThought && round.assistantItem.thought.length > 0) ||
                        (includeTools && round.assistantItem.toolSummaries.length > 0)),
                  );
                  const roundSelectableIds = [
                    ...(round.userItem ? [round.userItem.id] : []),
                    ...(assistantUsable && round.assistantItem ? [round.assistantItem.id] : []),
                  ];
                  const roundAllSelected =
                    roundSelectableIds.length > 0 &&
                    roundSelectableIds.every((id) => selectedIds.has(id));

                  return (
                    <div key={round.roundIndex} className={styles.acpShareRound}>
                      <div className={styles.acpShareRoundHead}>
                        <label className={styles.acpShareRoundToggle}>
                          <input
                            type="checkbox"
                            checked={roundAllSelected}
                            disabled={roundSelectableIds.length === 0}
                            onChange={() =>
                              handleToggleRound(round.userItem, round.assistantItem)
                            }
                          />
                          <span>
                            {isZh ? `第 ${round.roundIndex + 1} 轮` : `Turn ${round.roundIndex + 1}`}
                          </span>
                        </label>
                      </div>

                      {round.userItem && (
                        <div
                          className={`${styles.acpShareMsgRow}${
                            selectedIds.has(round.userItem.id)
                              ? ` ${styles.acpShareMsgRowSelected}`
                              : ''
                          }`}
                          onClick={(e) => handleToggleItem(round.userItem!.id, e.shiftKey)}
                        >
                          <input
                            type="checkbox"
                            checked={selectedIds.has(round.userItem.id)}
                            onChange={() => {}}
                            tabIndex={-1}
                          />
                          <span className={`${styles.acpShareRoleBadge} ${styles.acpShareRoleUser}`}>
                            {isZh ? '用户输入' : 'User'}
                          </span>
                          <span className={styles.acpShareMsgPreview}>
                            {round.userItem.preview}
                          </span>
                          {round.userItem.images.length > 0 && (
                            <span className={styles.acpShareMetaPill}>
                              <PictureOutlined /> {round.userItem.images.length}
                            </span>
                          )}
                        </div>
                      )}

                      {round.assistantItem && (
                        <div
                          className={`${styles.acpShareMsgRow}${
                            !assistantUsable
                              ? ` ${styles.acpShareMsgRowDisabled}`
                              : selectedIds.has(round.assistantItem.id)
                                ? ` ${styles.acpShareMsgRowSelected}`
                                : ''
                          }`}
                          onClick={(e) => {
                            if (!assistantUsable) return;
                            handleToggleItem(round.assistantItem!.id, e.shiftKey);
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={assistantUsable && selectedIds.has(round.assistantItem.id)}
                            disabled={!assistantUsable}
                            onChange={() => {}}
                            tabIndex={-1}
                          />
                          <span
                            className={`${styles.acpShareRoleBadge} ${styles.acpShareRoleAssistant}`}
                          >
                            {isZh ? '模型输出' : 'Assistant'}
                          </span>
                          <span className={styles.acpShareMsgPreview}>
                            {assistantUsable
                              ? round.assistantItem.preview
                              : isZh
                                ? '仅包含工具调用/思考过程（默认已忽略）'
                                : 'Tool/thinking only (excluded by default)'}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className={styles.acpShareFooter}>
              <span className={styles.acpShareCount}>
                {isZh
                  ? `已选 ${selectedPayloadMessages.length} 条消息`
                  : `${selectedPayloadMessages.length} message(s) selected`}
              </span>
              <div className={styles.acpShareFooterBtns}>
                <button type="button" className={styles.acpShareSecondaryBtn} onClick={onClose}>
                  {isZh ? '取消' : 'Cancel'}
                </button>
                <button
                  type="button"
                  className={styles.acpSharePrimaryBtn}
                  disabled={creating || selectedPayloadMessages.length === 0 || !platform?.shares}
                  onClick={() => void handleCreateShare()}
                >
                  <LinkOutlined />
                  <span>
                    {creating
                      ? isZh
                        ? '生成中…'
                        : 'Creating…'
                      : isZh
                        ? '生成分享链接'
                        : 'Create Share Link'}
                  </span>
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className={styles.acpShareExistingList}>
            {loadingShares ? (
              <div className={styles.acpShareEmpty}>{isZh ? '加载中…' : 'Loading…'}</div>
            ) : existingShares.length === 0 ? (
              <div className={styles.acpShareEmpty}>
                {isZh
                  ? '该会话还没有创建过分享链接。切换到「选择消息创建」即可生成一次性锁定快照。'
                  : 'No share links created for this session yet.'}
              </div>
            ) : (
              existingShares.map((item) => {
                const url = buildPublicShareUrl(item.shareId);
                return (
                  <div key={item.shareId} className={styles.acpShareExistingItem}>
                    <div className={styles.acpShareExistingMeta}>
                      <div className={styles.acpShareExistingTitle}>{item.title}</div>
                      <div className={styles.acpShareExistingSub}>
                        <span>{formatDateTime(item.createdAt)}</span>
                        <span>·</span>
                        <span>
                          {isZh ? `${item.messageCount} 条消息` : `${item.messageCount} messages`}
                        </span>
                      </div>
                    </div>
                    <div className={styles.acpShareExistingActions}>
                      <button
                        type="button"
                        className={styles.acpShareChipBtn}
                        onClick={() => void copyShareLink(item.shareId)}
                      >
                        {copiedId === item.shareId ? <CheckOutlined /> : <CopyOutlined />}
                        <span>
                          {copiedId === item.shareId
                            ? isZh
                              ? '已复制'
                              : 'Copied'
                            : isZh
                              ? '复制'
                              : 'Copy'}
                        </span>
                      </button>
                      <a
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.acpShareChipBtn}
                        title={isZh ? '打开只读页面' : 'Open share page'}
                      >
                        <ExportOutlined />
                      </a>
                      <button
                        type="button"
                        className={`${styles.acpShareChipBtn} ${styles.acpShareDangerBtn}`}
                        disabled={deletingId === item.shareId}
                        onClick={() => void handleDeleteShare(item.shareId)}
                        title={isZh ? '撤销并删除此分享' : 'Revoke share link'}
                      >
                        <DeleteOutlined />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
}
