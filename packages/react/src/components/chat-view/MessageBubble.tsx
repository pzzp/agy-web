import React, { useMemo, useState } from 'react';
import {
  FileTextOutlined,
  LinkOutlined,
  CopyOutlined,
  CheckOutlined,
  RightOutlined,
  SyncOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  EditOutlined,
  ReloadOutlined,
  ScissorOutlined,
  MergeCellsOutlined,
} from '@ant-design/icons';
import type { Message, MessagePart, SessionId, ToolCallState } from '@acp-components/core';
import type { ContentBlock } from '@acp-components/core';
import { sessionStore, isUserVisibleContent } from '@acp-components/core';
import { useOptionalFileNavigation } from '../../context/FileNavigationContext';
import { useCopy } from '../../hooks/useCopy';
import { openImageLightbox } from '../../hooks/useImageLightbox';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import type { WorkDetailsMode } from '../../hooks/useWorkbenchUi';
import { useI18n } from '../../i18n';
import { parseFileLink, safeDecode } from '../../utils/fileLink';
import {
  buildAgentBubbleSegments,
  extractPartRawMarkdown,
  getToolCallShareBlockId,
  sliceMarkdownUnits,
  splitMarkdownUnits,
  type ShareSelectionController,
} from '../../utils/shareSession';
import { isViewableInFileViewer } from '../../utils/viewableFile';
import { Markdown } from '../markdown';
import { ToolCallCard } from './ToolCallCard';
import { ThoughtView } from './ThoughtView';
import { PlanView } from './PlanView';
import styles from './chat-view.module.scss';

// ---------------------------------------------------------------------------
// Agent text extraction - walks message parts to collect all visible text so
// the hover copy button can copy the agent reply as plain text.
// ---------------------------------------------------------------------------

function extractAgentText(messages: Message[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type === 'content') {
        for (const block of part.content) {
          if (!isUserVisibleContent(block)) continue;
          if (block.type === 'text') {
            parts.push((block as { text: string }).text);
          }
        }
      }
    }
  }
  return parts.join('\n\n');
}

/** Hover-revealed copy button for agent message bubbles. */
function AgentCopyButton({ messages }: { messages: Message[] }) {
  const { copied, copy } = useCopy();
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={styles.acpMessageBubbleCopyBtn}
      onClick={() => void copy(extractAgentText(messages))}
      aria-label={t('agentMessage.copy')}
      title={t('agentMessage.copy')}
    >
      {copied ? <CheckOutlined /> : <CopyOutlined />}
    </button>
  );
}

export interface MessageBubbleProps {
  sessionId: SessionId | null;
  messages: Message[];
  isStreaming?: boolean;
  onNavigateFile?: (path: string, line?: number | null) => void;
  onRetry?: () => void;
  shareSelection?: ShareSelectionController;
}

export interface ShareSelectRowProps {
  blockId: string;
  selected: boolean;
  onToggle: (blockId: string, shiftKey: boolean) => void;
  label: string;
  align?: 'top' | 'center';
  children: React.ReactNode;
}

/** In-chat selection wrapper placing a circular checkbox gutter beside a selectable block. */
export function ShareSelectRow({
  blockId,
  selected,
  onToggle,
  label,
  align = 'top',
  children,
}: ShareSelectRowProps) {
  return (
    <div
      className={`${styles.acpShareSelectRow}${selected ? ` ${styles.acpShareSelectRowSelected}` : ''}`}
      data-share-block-id={blockId}
      data-share-selected={selected ? 'true' : 'false'}
      onClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, a, input, textarea, select, summary, [role="button"]')) return;
        const sel = typeof window !== 'undefined' ? window.getSelection() : null;
        if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
        onToggle(blockId, e.shiftKey);
      }}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={label}
        className={`${styles.acpShareSelectCheck}${selected ? ` ${styles.acpShareSelectCheckChecked}` : ''}${align === 'center' ? ` ${styles.acpShareSelectCheckCenter}` : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          onToggle(blockId, e.shiftKey);
        }}
      >
        {selected && <CheckOutlined />}
      </button>
      <div className={styles.acpShareSelectBody}>{children}</div>
    </div>
  );
}

function renderContent(
  content: ContentBlock,
  onNavigateFile?: (path: string, line?: number | null) => void,
  cwd?: string | null,
) {
  if (!isUserVisibleContent(content)) return null;
  switch (content.type) {
    case 'text':
      return (
        <Markdown onNavigateFile={onNavigateFile} cwd={cwd}>
          {(content as { text: string }).text}
        </Markdown>
      );
    case 'resource': {
      const res = content as { resource: { uri: string; text?: string; mimeType?: string } };
      const rawName = res.resource.uri.split(/[/\\]/).pop() || res.resource.uri;
      const fileName = safeDecode(rawName);
      const parsed = onNavigateFile ? parseFileLink(res.resource.uri, cwd) : null;
      const target =
        parsed && isViewableInFileViewer(parsed.path, res.resource.mimeType) ? parsed : null;
      return (
        <div
          className={styles.acpMessageBubbleResource}
          onClick={target ? () => onNavigateFile!(target.path, target.line) : undefined}
          role={target ? 'button' : undefined}
          tabIndex={target ? 0 : undefined}
          style={target ? { cursor: 'pointer' } : undefined}
        >
          <span><FileTextOutlined /></span>
          <div>
            <div className={styles.acpMessageBubbleResourceName}>{fileName}</div>
          </div>
        </div>
      );
    }
    case 'resource_link': {
      const link = content as { uri: string; name: string; mimeType?: string | null };
      const parsed = onNavigateFile ? parseFileLink(link.uri, cwd) : null;
      const target =
        parsed && isViewableInFileViewer(parsed.path, link.mimeType) ? parsed : null;
      return (
        <div
          className={styles.acpMessageBubbleResource}
          onClick={target ? () => onNavigateFile!(target.path, target.line) : undefined}
          role={target ? 'button' : undefined}
          tabIndex={target ? 0 : undefined}
          style={target ? { cursor: 'pointer' } : undefined}
        >
          <span><LinkOutlined /></span>
          <span className={styles.acpMessageBubbleResourceName}>{link.name || link.uri}</span>
        </div>
      );
    }
    case 'image': {
      const img = content as { data: string; mimeType: string; uri?: string | null };
      const src = `data:${img.mimeType};base64,${img.data}`;
      return (
        <img
          className={styles.acpMessageBubbleImage}
          src={src}
          alt={img.uri || 'image'}
          onClick={() => openImageLightbox(src, img.uri || 'image')}
          style={{ cursor: 'zoom-in' }}
        />
      );
    }
    default:
      return null;
  }
}

function renderPart(
  part: MessagePart,
  partIndex: number,
  sessionId: SessionId | null,
  messageId: string,
  isStreaming?: boolean,
  onNavigateFile?: (path: string, line?: number | null) => void,
  cwd?: string | null,
) {
  function setThoughtExpanded(value: boolean) {
    if (!sessionId) return;
    sessionStore.getState().setPartExpanded(sessionId, messageId, partIndex, value);
  }

  switch (part.type) {
    case 'thought': {
      return (
        <ThoughtView
          key={partIndex}
          thought={part.thought}
          isStreaming={!!isStreaming}
          expanded={part.expanded}
          onExpandedChange={setThoughtExpanded}
        />
      );
    }
    case 'tool_calls':
      return part.toolCalls.map((tc) => {
        const tcExpanded = tc.expanded ?? false;
        function setTcExpanded(value: boolean) {
          if (!sessionId) return;
          sessionStore.getState().setToolCallExpanded(sessionId, tc.toolCallId, value);
        }
        return (
          <ToolCallCard
            key={tc.toolCallId}
            sessionId={sessionId}
            toolCall={tc}
            onNavigate={onNavigateFile}
            expanded={tcExpanded}
            onExpandedChange={setTcExpanded}
          />
        );
      });
    case 'content':
      return part.content.map((block, j) => (
        <React.Fragment key={j}>{renderContent(block, onNavigateFile, cwd)}</React.Fragment>
      ));
    case 'plan':
      if (part.markdown !== undefined) {
        return (
          <Markdown key={partIndex} onNavigateFile={onNavigateFile} cwd={cwd}>
            {part.markdown}
          </Markdown>
        );
      }
      if (!part.plan.every((e) => e.status === 'completed')) return null;
      return <PlanView key={partIndex} entries={part.plan} isStreaming={false} />;
    case 'notice':
      return <div key={partIndex}><strong>{part.title}</strong>{part.description && <p>{part.description}</p>}</div>;
  }
}

function areMessagesEqual(a: Message[], b: Message[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function summarizeToolKinds(toolCalls: ToolCallState[], isZh: boolean): string {
  let reads = 0;
  let edits = 0;
  let execs = 0;
  let searches = 0;
  let other = 0;
  for (const tc of toolCalls) {
    const name = (tc.name ?? '').toLowerCase();
    if (tc.kind === 'read' || name.includes('read') || name.includes('view')) reads++;
    else if (tc.kind === 'edit' || name.includes('edit') || name.includes('write')) edits++;
    else if (tc.kind === 'execute' || name.includes('command') || name.includes('bash')) execs++;
    else if (tc.kind === 'search' || name.includes('search') || name.includes('grep') || name.includes('find')) searches++;
    else other++;
  }
  const segs: string[] = [];
  if (reads > 0) segs.push(isZh ? `${reads} 读` : `${reads} read`);
  if (edits > 0) segs.push(isZh ? `${edits} 改` : `${edits} edit`);
  if (execs > 0) segs.push(isZh ? `${execs} 命令` : `${execs} cmd`);
  if (searches > 0) segs.push(isZh ? `${searches} 搜` : `${searches} search`);
  if (other > 0) segs.push(isZh ? `${other} 其它` : `${other} other`);
  return segs.join(' · ');
}

function collectEditedFiles(messages: Message[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  const addPath = (p?: string | null) => {
    if (!p || typeof p !== 'string') return;
    const trimmed = p.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    files.push(trimmed);
  };
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type !== 'tool_calls') continue;
      for (const tc of part.toolCalls) {
        const name = (tc.name ?? '').toLowerCase();
        const isEdit =
          tc.kind === 'edit' ||
          name.includes('edit') ||
          name.includes('write') ||
          name.includes('replace') ||
          name.includes('patch');
        if (!isEdit) continue;
        for (const loc of tc.locations ?? []) {
          addPath(loc.path);
        }
        for (const item of tc.content ?? []) {
          if (item.type === 'diff') {
            if (item.path) addPath(item.path);
            for (const ch of item.changes ?? []) {
              addPath(ch.path ?? ch.oldPath);
            }
          }
        }
        if (tc.rawInput && typeof tc.rawInput === 'object' && !Array.isArray(tc.rawInput)) {
          const rec = tc.rawInput as Record<string, unknown>;
          for (const k of ['Path', 'path', 'TargetFile', 'filePath']) {
            if (typeof rec[k] === 'string') addPath(rec[k] as string);
          }
        }
      }
    }
  }
  return files;
}

function ToolCallGroup({
  sessionId,
  toolCalls,
  workDetailsMode,
  onNavigateFile,
}: {
  sessionId: SessionId | null;
  toolCalls: ToolCallState[];
  workDetailsMode: WorkDetailsMode;
  onNavigateFile?: (path: string, line?: number | null) => void;
}) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);

  const runningCalls = toolCalls.filter(
    (tc) => tc.status === 'in_progress' || tc.status === 'pending',
  );
  const failedCount = toolCalls.filter((tc) => tc.status === 'failed').length;
  const doneCount = toolCalls.length - runningCalls.length;
  const summary = useMemo(() => summarizeToolKinds(toolCalls, isZh), [toolCalls, isZh]);
  const activeTitle = runningCalls[runningCalls.length - 1]?.title;

  const autoExpanded =
    workDetailsMode === 'detailed' && (runningCalls.length > 0 || failedCount > 0);
  const expanded = manualExpanded ?? autoExpanded;

  return (
    <div className={styles.acpToolGroup}>
      <button
        type="button"
        className={styles.acpToolGroupHeader}
        onClick={() => setManualExpanded(!expanded)}
        aria-expanded={expanded}
      >
        <span className={`${styles.acpToolGroupChevron}${expanded ? ` ${styles.acpToolGroupChevronOpen}` : ''}`}>
          <RightOutlined />
        </span>
        <span
          className={`${styles.acpToolGroupStatus} ${
            runningCalls.length > 0
              ? styles.acpToolGroupStatusRunning
              : failedCount > 0
                ? styles.acpToolGroupStatusFailed
                : styles.acpToolGroupStatusDone
          }`}
        >
          {runningCalls.length > 0 ? (
            <SyncOutlined spin />
          ) : failedCount > 0 ? (
            <CloseCircleFilled />
          ) : (
            <CheckCircleFilled />
          )}
        </span>
        <span className={styles.acpToolGroupTitle}>
          {runningCalls.length > 0
            ? isZh
              ? `正在执行工具 (${doneCount}/${toolCalls.length})${activeTitle ? ` · ${activeTitle}` : ''}`
              : `Running tools (${doneCount}/${toolCalls.length})${activeTitle ? ` · ${activeTitle}` : ''}`
            : isZh
              ? `已执行 ${toolCalls.length} 项工具调用`
              : `${toolCalls.length} tool ${toolCalls.length === 1 ? 'call' : 'calls'}`}
        </span>
        {summary && <span className={styles.acpToolGroupSummary}>{summary}</span>}
      </button>
      {expanded && (
        <div className={styles.acpToolGroupBody}>
          {toolCalls.map((tc) => {
            const tcExpanded =
              tc.expanded ??
              (workDetailsMode === 'detailed' &&
                (tc.status === 'in_progress' || tc.status === 'failed'));
            return (
              <ToolCallCard
                key={tc.toolCallId}
                sessionId={sessionId}
                toolCall={tc}
                onNavigate={onNavigateFile}
                expanded={tcExpanded}
                onExpandedChange={(value) => {
                  if (!sessionId) return;
                  sessionStore.getState().setToolCallExpanded(sessionId, tc.toolCallId, value);
                }}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

export const MessageBubble = React.memo(function MessageBubble({ sessionId, messages, isStreaming = false, onNavigateFile, onRetry, shareSelection }: MessageBubbleProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const workDetailsMode = workbenchUiStore((s) => s.workDetailsMode);
  const navCtx = useOptionalFileNavigation();
  const resolvedNavigateFile = onNavigateFile ?? navCtx?.onNavigateFile;
  const resolvedCwd = navCtx?.cwd;

  const editedFiles = useMemo(() => collectEditedFiles(messages), [messages]);

  const segments = useMemo(
    () => buildAgentBubbleSegments(messages, isStreaming),
    [messages, isStreaming],
  );

  const wrapSelectable = (
    blockId: string,
    label: string,
    node: React.ReactNode,
    align: 'top' | 'center' = 'top',
  ) => {
    if (!shareSelection || !shareSelection.selectableIds.has(blockId)) {
      return node;
    }
    return (
      <ShareSelectRow
        key={blockId}
        blockId={blockId}
        selected={shareSelection.selectedIds.has(blockId)}
        onToggle={shareSelection.onToggle}
        label={label}
        align={align}
      >
        {node}
      </ShareSelectRow>
    );
  };

  return (
    <div
      className={`${styles.acpMessageBubble} ${styles.acpMessageBubbleAgent}${
        shareSelection ? ` ${styles.acpMessageBubbleSelecting}` : ''
      }`}
    >
      <div className={styles.acpMessageBubbleContent}>
        {segments.map((seg) => {
          if (seg.kind === 'tool_group') {
            if (workDetailsMode === 'verbose') {
              return (
                <React.Fragment key={seg.key}>
                  {seg.toolCalls.map((tc, idx) => {
                    const blockId = getToolCallShareBlockId(seg.shareBlockId, tc.toolCallId, idx);
                    const card = (
                      <ToolCallCard
                        key={tc.toolCallId}
                        sessionId={sessionId}
                        toolCall={tc}
                        onNavigate={resolvedNavigateFile}
                        expanded={tc.expanded ?? true}
                        onExpandedChange={(value) => {
                          if (!sessionId) return;
                          sessionStore.getState().setToolCallExpanded(sessionId, tc.toolCallId, value);
                        }}
                      />
                    );
                    const label = isZh
                      ? `选择工具调用：${tc.title || tc.name || '工具'}`
                      : `Select tool call: ${tc.title || tc.name || 'tool'}`;
                    return wrapSelectable(blockId, label, card, 'center');
                  })}
                </React.Fragment>
              );
            }
            const toolNode =
              seg.toolCalls.length === 1 && workDetailsMode !== 'compact' ? (
                <ToolCallCard
                  key={seg.toolCalls[0].toolCallId}
                  sessionId={sessionId}
                  toolCall={seg.toolCalls[0]}
                  onNavigate={resolvedNavigateFile}
                  expanded={
                    seg.toolCalls[0].expanded ??
                    (workDetailsMode === 'detailed' &&
                      (seg.toolCalls[0].status === 'in_progress' ||
                        seg.toolCalls[0].status === 'failed'))
                  }
                  onExpandedChange={(value) => {
                    if (!sessionId) return;
                    sessionStore
                      .getState()
                      .setToolCallExpanded(sessionId, seg.toolCalls[0].toolCallId, value);
                  }}
                />
              ) : (
                <ToolCallGroup
                  key={seg.key}
                  sessionId={sessionId}
                  toolCalls={seg.toolCalls}
                  workDetailsMode={workDetailsMode}
                  onNavigateFile={resolvedNavigateFile}
                />
              );
            const toolLabel = isZh
              ? `选择工具调用（${seg.toolCalls.length} 项）`
              : `Select tool calls (${seg.toolCalls.length})`;
            return (
              <React.Fragment key={seg.key}>
                {wrapSelectable(seg.shareBlockId, toolLabel, toolNode, 'center')}
              </React.Fragment>
            );
          }
          if (seg.kind === 'stop_reason') {
            const isRetryable = seg.stopReason !== 'end_turn';
            return (
              <div key={seg.key} className={styles.acpMessageBubbleStopReason}>
                <span>{t(`stopReason.${seg.stopReason}`)}</span>
                {!isStreaming && isRetryable && onRetry && (
                  <button
                    type="button"
                    className={styles.acpMessageBubbleRetryBtn}
                    onClick={onRetry}
                  >
                    <ReloadOutlined />
                    <span>{isZh ? '重试' : 'Retry'}</span>
                  </button>
                )}
              </div>
            );
          }
          const partLabel =
            seg.part.type === 'thought'
              ? isZh
                ? '选择思考过程'
                : 'Select thinking block'
              : isZh
                ? '选择模型输出'
                : 'Select model output';

          if (shareSelection?.onSplitBlock) {
            const rawMd = extractPartRawMarkdown(seg.part);
            if (rawMd) {
              const units = splitMarkdownUnits(rawMd);
              if (units.length >= 2) {
                const cuts = shareSelection.blockSplits?.[seg.shareBlockId] ?? [];
                const slices = sliceMarkdownUnits(seg.shareBlockId, rawMd, units, cuts);
                const nonTextBlocks =
                  seg.part.type === 'content'
                    ? seg.part.content.filter(
                        (b) =>
                          isUserVisibleContent(b) &&
                          b.type !== 'text' &&
                          !(b.type === 'resource' && !(b as { resource?: { uri?: string } }).resource?.uri),
                      )
                    : [];

                if (slices.length > 0 && slices.some((s) => shareSelection.selectableIds.has(s.id))) {
                  return (
                    <React.Fragment key={seg.key}>
                      {slices.map((slice, sIdx) => (
                        <React.Fragment key={slice.id}>
                          {wrapSelectable(
                            slice.id,
                            partLabel,
                            <div className={styles.acpShareSplitSlice}>
                              {slice.units.map((unit, uIdx) => (
                                <React.Fragment key={`${unit.start}-${unit.end}`}>
                                  {uIdx > 0 && (
                                    <div
                                      className={styles.acpShareSplitSeam}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        shareSelection.onSplitBlock!(seg.shareBlockId, unit.start);
                                      }}
                                    >
                                      <button
                                        type="button"
                                        className={styles.acpShareSplitBtn}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          shareSelection.onSplitBlock!(seg.shareBlockId, unit.start);
                                        }}
                                        title={
                                          isZh
                                            ? '在此处拆分为两段分别选择'
                                            : 'Split into two selectable blocks here'
                                        }
                                      >
                                        <ScissorOutlined />
                                        <span>{isZh ? '在此处拆分' : 'Split here'}</span>
                                      </button>
                                    </div>
                                  )}
                                  <div className={styles.acpShareSplitUnit}>
                                    <Markdown onNavigateFile={resolvedNavigateFile} cwd={resolvedCwd}>
                                      {unit.text}
                                    </Markdown>
                                  </div>
                                </React.Fragment>
                              ))}
                              {sIdx === slices.length - 1 &&
                                nonTextBlocks.map((b, j) => (
                                  <React.Fragment key={`nontext-${j}`}>
                                    {renderContent(b, resolvedNavigateFile, resolvedCwd)}
                                  </React.Fragment>
                                ))}
                            </div>,
                            'top',
                          )}
                          {slice.cutAfter !== undefined && (
                            <div className={styles.acpShareMergeSeam}>
                              <button
                                type="button"
                                className={styles.acpShareMergeBtn}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  shareSelection.onMergeSplit?.(seg.shareBlockId, slice.cutAfter!);
                                }}
                                title={isZh ? '合并上下两段' : 'Merge split blocks'}
                              >
                                <MergeCellsOutlined />
                                <span>{isZh ? '合并' : 'Merge'}</span>
                              </button>
                            </div>
                          )}
                        </React.Fragment>
                      ))}
                    </React.Fragment>
                  );
                }
              }
            }
          }

          const partNode = renderPart(
            seg.part,
            seg.partIndex,
            sessionId,
            seg.messageId,
            seg.isStreamingThought,
            resolvedNavigateFile,
            resolvedCwd,
          );
          return (
            <React.Fragment key={seg.key}>
              {wrapSelectable(
                seg.shareBlockId,
                partLabel,
                partNode,
                seg.part.type === 'thought' ? 'center' : 'top',
              )}
            </React.Fragment>
          );
        })}
        {!isStreaming && editedFiles.length > 0 && (
          <div className={styles.acpEditedFilesStrip}>
            <span className={styles.acpEditedFilesLabel}>
              <EditOutlined />
              <span>
                {isZh
                  ? `改动 ${editedFiles.length} 个文件`
                  : `Edited ${editedFiles.length} file${editedFiles.length > 1 ? 's' : ''}`}
              </span>
            </span>
            <div className={styles.acpEditedFilesChips}>
              {editedFiles.slice(0, 10).map((filePath) => {
                const basename = filePath.replace(/\\/g, '/').split('/').pop() || filePath;
                return (
                  <button
                    key={filePath}
                    type="button"
                    className={styles.acpEditedFileChip}
                    onClick={() => resolvedNavigateFile?.(filePath)}
                    disabled={!resolvedNavigateFile}
                    title={filePath}
                  >
                    <FileTextOutlined />
                    <span>{basename}</span>
                  </button>
                );
              })}
              {editedFiles.length > 10 && (
                <span className={styles.acpEditedFilesMore}>+{editedFiles.length - 10}</span>
              )}
            </div>
          </div>
        )}
        {!isStreaming && !shareSelection && <AgentCopyButton messages={messages} />}
      </div>
    </div>
  );
}, (prevProps, nextProps) => {
  return (
    prevProps.sessionId === nextProps.sessionId &&
    prevProps.isStreaming === nextProps.isStreaming &&
    prevProps.onNavigateFile === nextProps.onNavigateFile &&
    prevProps.onRetry === nextProps.onRetry &&
    prevProps.shareSelection === nextProps.shareSelection &&
    areMessagesEqual(prevProps.messages, nextProps.messages)
  );
});
