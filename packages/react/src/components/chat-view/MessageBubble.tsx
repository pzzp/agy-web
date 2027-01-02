import React, { useMemo, useState } from 'react';
import {
  FileTextOutlined,
  LinkOutlined,
  CopyOutlined,
  CheckOutlined,
  RightOutlined,
  SyncOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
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
import { useI18n } from '../../i18n';
import { parseFileLink, safeDecode } from '../../utils/fileLink';
import {
  buildAgentBubbleSegments,
  extractPartRawMarkdown,
  sliceMarkdownUnits,
  splitMarkdownUnits,
  type AgentBubbleSegment,
  type ShareSelectionController,
} from '../../utils/shareSession';
import { isViewableInFileViewer } from '../../utils/viewableFile';
import { Markdown } from '../markdown';
import {
  ToolCallCard,
  TOOL_KIND_META,
  TOOL_KIND_ORDER,
  normalizeToolStatus,
  resolveToolCallKind,
  type ToolKindCategory,
  type ToolKindTone,
} from './ToolCallCard';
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

const toolGroupKindChipClass: Record<ToolKindTone, string> = {
  read: styles.acpToolGroupKindChipRead,
  edit: styles.acpToolGroupKindChipEdit,
  execute: styles.acpToolGroupKindChipExecute,
  search: styles.acpToolGroupKindChipSearch,
  delete: styles.acpToolGroupKindChipDelete,
  subagent: styles.acpToolGroupKindChipSubagent,
  other: styles.acpToolGroupKindChipOther,
};

function summarizeToolKinds(toolCalls: ToolCallState[]): Array<{ kind: ToolKindCategory; count: number }> {
  const counts = new Map<ToolKindCategory, number>();
  for (const tc of toolCalls) {
    const kind = resolveToolCallKind(tc);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const result: Array<{ kind: ToolKindCategory; count: number }> = [];
  for (const kind of TOOL_KIND_ORDER) {
    const count = counts.get(kind);
    if (count) result.push({ kind, count });
  }
  return result;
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
        const kind = resolveToolCallKind(tc);
        if (kind !== 'edit' && kind !== 'write') continue;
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

function renderKindChip(
  kind: ToolKindCategory,
  label: string,
  count?: number,
) {
  const meta = TOOL_KIND_META[kind];
  return (
    <span
      key={kind}
      className={`${styles.acpToolGroupKindChip} ${toolGroupKindChipClass[meta.tone]}`}
      data-tool-kind={kind}
    >
      <span className={styles.acpToolGroupKindIcon}>{meta.icon}</span>
      {count !== undefined && <span className={styles.acpToolGroupKindCount}>{count}</span>}
      <span>{label}</span>
    </span>
  );
}

type WorkProcessSegment =
  | Extract<AgentBubbleSegment, { kind: 'tool_group' }>
  | (Extract<AgentBubbleSegment, { kind: 'part' }> & {
      part: Extract<MessagePart, { type: 'thought' }>;
    });

type RenderedBubbleItem =
  | { kind: 'segment'; segment: AgentBubbleSegment }
  | { kind: 'process'; key: string; items: WorkProcessSegment[] };

function isWorkSegment(seg: AgentBubbleSegment): seg is WorkProcessSegment {
  return seg.kind === 'tool_group' || (seg.kind === 'part' && seg.part.type === 'thought');
}

function isHiddenPartSegment(seg: AgentBubbleSegment): boolean {
  if (seg.kind !== 'part') return false;
  const { part } = seg;
  if (part.type === 'plan') {
    return part.markdown === undefined && !part.plan.every((e) => e.status === 'completed');
  }
  if (part.type === 'content') {
    return part.content.every(
      (b) => !isUserVisibleContent(b) || (b.type === 'text' && !b.text.trim()),
    );
  }
  return false;
}

/**
 * In normal chat reading mode, collapse consecutive `thought` + `tool_calls`
 * segments into one quiet, expandable process timeline. Single-thought or
 * single-tool runs stay direct with zero redundant wrapper.
 */
function groupConsecutiveWorkSegments(
  segments: readonly AgentBubbleSegment[],
): RenderedBubbleItem[] {
  const out: RenderedBubbleItem[] = [];
  let buf: WorkProcessSegment[] = [];

  const flush = () => {
    if (buf.length === 0) return;
    if (buf.length === 1) {
      const only = buf[0];
      if (only.kind === 'part') {
        // Single thought without adjacent tools: render ThoughtView directly.
        out.push({ kind: 'segment', segment: only });
      } else if (only.toolCalls.length === 1) {
        // Single tool call without adjacent thoughts: render ToolCallCard directly.
        out.push({ kind: 'segment', segment: only });
      } else {
        out.push({ kind: 'process', key: `proc-${only.key}`, items: buf });
      }
    } else {
      out.push({ kind: 'process', key: `proc-${buf[0].key}`, items: buf });
    }
    buf = [];
  };

  for (const seg of segments) {
    if (isWorkSegment(seg)) {
      buf.push(seg);
    } else if (isHiddenPartSegment(seg)) {
      continue;
    } else {
      flush();
      out.push({ kind: 'segment', segment: seg });
    }
  }
  flush();
  return out;
}

function WorkProcessGroup({
  sessionId,
  items,
  isLive = false,
  onNavigateFile,
}: {
  sessionId: SessionId | null;
  items: readonly WorkProcessSegment[];
  isLive?: boolean;
  onNavigateFile?: (path: string, line?: number | null) => void;
}) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const [expanded, setExpanded] = useState(false);

  const allToolCalls = useMemo(() => {
    const list: ToolCallState[] = [];
    for (const item of items) {
      if (item.kind === 'tool_group') {
        list.push(...item.toolCalls);
      }
    }
    return list;
  }, [items]);

  const thoughtCount = useMemo(
    () => items.reduce((acc, item) => acc + (item.kind === 'part' ? 1 : 0), 0),
    [items],
  );
  const hasStreamingThought = useMemo(
    () => items.some((item) => item.kind === 'part' && item.isStreamingThought),
    [items],
  );

  const statusSummary = useMemo(() => {
    const pending: ToolCallState[] = [];
    const inProgress: ToolCallState[] = [];
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    for (const tc of allToolCalls) {
      const st = normalizeToolStatus(tc.status);
      if (st === 'in_progress') inProgress.push(tc);
      else if (st === 'pending') pending.push(tc);
      else if (st === 'completed') completed++;
      else if (st === 'failed') failed++;
      else if (st === 'cancelled') cancelled++;
    }
    return { pending, inProgress, completed, failed, cancelled };
  }, [allToolCalls]);

  const kindCounts = useMemo(() => summarizeToolKinds(allToolCalls), [allToolCalls]);

  const activeCount = statusSummary.inProgress.length + statusSummary.pending.length;
  const activeTool =
    statusSummary.inProgress[statusSummary.inProgress.length - 1] ??
    statusSummary.pending[statusSummary.pending.length - 1];
  const isRunning = activeCount > 0 || hasStreamingThought || (isLive && allToolCalls.length > 0);
  const processState = isRunning
    ? 'running'
    : statusSummary.failed > 0
      ? 'failed'
      : 'completed';
  const activeToolStatus = activeTool ? normalizeToolStatus(activeTool.status) : null;
  const settledCount = statusSummary.completed + statusSummary.failed + statusSummary.cancelled;

  return (
    <div
      className={styles.acpProcessGroup}
      data-process-group="true"
      data-process-state={processState}
    >
      <button
        type="button"
        className={`${styles.acpProcessGroupTrigger}${
          expanded ? ` ${styles.acpProcessGroupTriggerOpen}` : ''
        }`}
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
      >
        <span
          className={`${styles.acpToolGroupChevron}${expanded ? ` ${styles.acpToolGroupChevronOpen}` : ''}`}
        >
          <RightOutlined />
        </span>
        <span
          className={`${styles.acpToolGroupStatus} ${
            isRunning
              ? styles.acpToolGroupStatusRunning
              : statusSummary.failed > 0
                ? styles.acpToolGroupStatusFailed
                : styles.acpToolGroupStatusDone
          }`}
        >
          {isRunning ? (
            <SyncOutlined spin />
          ) : statusSummary.failed > 0 ? (
            <CloseCircleOutlined />
          ) : (
            <CheckCircleOutlined />
          )}
        </span>

        {activeTool ? (
          <>
            {(() => {
              const activeKind = resolveToolCallKind(activeTool);
              const meta = TOOL_KIND_META[activeKind];
              return renderKindChip(activeKind, t(meta.i18nKey, meta.fallbackLabel));
            })()}
            <span className={styles.acpProcessGroupActiveTitle}>
              {activeTool.title || activeTool.name || 'Tool call'}
            </span>
            <span className={styles.acpProcessGroupStatePill}>
              {activeToolStatus === 'pending'
                ? t('toolStatus.pending', 'Pending')
                : t('toolStatus.inProgress', 'Running')}
              {activeCount > 1 ? ` +${activeCount - 1}` : ''}
            </span>
            {allToolCalls.length > 1 && (
              <span className={styles.acpProcessGroupProgress}>
                {settledCount}/{allToolCalls.length}
              </span>
            )}
            {statusSummary.failed > 0 && (
              <span className={styles.acpProcessGroupFailedMeta}>
                {isZh ? `${statusSummary.failed} 失败` : `${statusSummary.failed} failed`}
              </span>
            )}
          </>
        ) : isRunning ? (
          <>
            <span className={styles.acpProcessGroupStatePill}>
              {hasStreamingThought
                ? t('thought.thinking', 'Thinking...')
                : t('toolStatus.processing', 'Working…')}
            </span>
            {kindCounts.length > 0 && (
              <span className={styles.acpToolGroupSummary}>
                {kindCounts.map(({ kind, count }) => {
                  const meta = TOOL_KIND_META[kind];
                  return renderKindChip(kind, t(meta.i18nKey, meta.fallbackLabel), count);
                })}
              </span>
            )}
            {statusSummary.failed > 0 && (
              <span className={styles.acpProcessGroupFailedMeta}>
                {isZh ? `${statusSummary.failed} 失败` : `${statusSummary.failed} failed`}
              </span>
            )}
          </>
        ) : kindCounts.length > 0 ? (
          <>
            <span className={styles.acpToolGroupSummary}>
              {kindCounts.map(({ kind, count }) => {
                const meta = TOOL_KIND_META[kind];
                return renderKindChip(kind, t(meta.i18nKey, meta.fallbackLabel), count);
              })}
            </span>
            {statusSummary.failed > 0 && (
              <span className={styles.acpProcessGroupFailedMeta}>
                {isZh ? `${statusSummary.failed} 失败` : `${statusSummary.failed} failed`}
              </span>
            )}
            {statusSummary.cancelled > 0 && (
              <span className={styles.acpProcessGroupMeta}>
                · {isZh ? `${statusSummary.cancelled} 已取消` : `${statusSummary.cancelled} cancelled`}
              </span>
            )}
            {(statusSummary.failed > 0 || statusSummary.cancelled > 0) &&
              statusSummary.completed > 0 && (
                <span className={styles.acpProcessGroupProgress}>
                  {isZh
                    ? `${statusSummary.completed}/${allToolCalls.length} 完成`
                    : `${statusSummary.completed}/${allToolCalls.length} done`}
                </span>
              )}
            {thoughtCount > 0 && (
              <span className={styles.acpProcessGroupMeta}>
                · {isZh ? '含思考' : 'Thought'}
              </span>
            )}
          </>
        ) : (
          <span className={styles.acpProcessGroupMeta}>
            {t('thought.title', 'Thought')}
            {thoughtCount > 1 ? ` (${thoughtCount})` : ''}
          </span>
        )}
      </button>

      {expanded && (
        <div className={styles.acpProcessGroupTimeline}>
          {items.map((item) => {
            if (item.kind === 'part') {
              return (
                <div key={item.key} className={styles.acpProcessGroupThought}>
                  <ThoughtView
                    thought={item.part.thought}
                    isStreaming={Boolean(item.isStreamingThought)}
                    expanded={item.part.expanded}
                    onExpandedChange={(value) => {
                      if (!sessionId) return;
                      sessionStore
                        .getState()
                        .setPartExpanded(sessionId, item.messageId, item.partIndex, value);
                    }}
                  />
                </div>
              );
            }
            return item.toolCalls.map((tc) => (
              <ToolCallCard
                key={tc.toolCallId}
                sessionId={sessionId}
                toolCall={tc}
                onNavigate={onNavigateFile}
                expanded={Boolean(tc.expanded)}
                onExpandedChange={(value) => {
                  if (!sessionId) return;
                  sessionStore.getState().setToolCallExpanded(sessionId, tc.toolCallId, value);
                }}
              />
            ));
          })}
        </div>
      )}
    </div>
  );
}

export const MessageBubble = React.memo(function MessageBubble({ sessionId, messages, isStreaming = false, onNavigateFile, onRetry, shareSelection }: MessageBubbleProps) {
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const navCtx = useOptionalFileNavigation();
  const resolvedNavigateFile = onNavigateFile ?? navCtx?.onNavigateFile;
  const resolvedCwd = navCtx?.cwd;

  const editedFiles = useMemo(() => collectEditedFiles(messages), [messages]);

  const segments = useMemo(
    () => buildAgentBubbleSegments(messages, isStreaming),
    [messages, isStreaming],
  );

  const renderedItems = useMemo<RenderedBubbleItem[]>(
    () =>
      shareSelection
        ? segments.map((segment) => ({ kind: 'segment', segment }))
        : groupConsecutiveWorkSegments(segments),
    [segments, shareSelection],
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
        {renderedItems.map((item, itemIdx) => {
          if (item.kind === 'process') {
            return (
              <WorkProcessGroup
                key={item.key}
                sessionId={sessionId}
                items={item.items}
                isLive={isStreaming && itemIdx === renderedItems.length - 1}
                onNavigateFile={resolvedNavigateFile}
              />
            );
          }
          const seg = item.segment;
          if (seg.kind === 'tool_group') {
            const toolNode =
              seg.toolCalls.length === 1 ? (
                <ToolCallCard
                  key={seg.toolCalls[0].toolCallId}
                  sessionId={sessionId}
                  toolCall={seg.toolCalls[0]}
                  onNavigate={resolvedNavigateFile}
                  expanded={Boolean(seg.toolCalls[0].expanded)}
                  onExpandedChange={(value) => {
                    if (!sessionId) return;
                    sessionStore
                      .getState()
                      .setToolCallExpanded(sessionId, seg.toolCalls[0].toolCallId, value);
                  }}
                />
              ) : (
                <WorkProcessGroup
                  key={seg.key}
                  sessionId={sessionId}
                  items={[seg]}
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
