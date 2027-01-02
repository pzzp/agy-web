import React, { useMemo } from 'react';
import {
  FileTextOutlined,
  FileAddOutlined,
  EditOutlined,
  DeleteOutlined,
  SwapOutlined,
  SearchOutlined,
  CodeOutlined,
  BulbOutlined,
  GlobalOutlined,
  SyncOutlined,
  ToolOutlined,
  RightOutlined,
  CopyOutlined,
  CheckOutlined,
  RobotOutlined,
  ClockCircleOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  StopOutlined,
} from '@ant-design/icons';
import type { ToolCallState, SessionId } from '@acp-components/core';
import type { ToolCallLocation } from '@acp-components/core';
import {
  DiffView,
  extractEditActionsFromRawInput,
  getComputedDiff,
  isWriteOnlyTool,
  type ComputedDiff,
  type DiffEntry,
} from '../diff-view';
import { useSessionTerminals } from '../../hooks/useSession';
import { useCopy } from '../../hooks/useCopy';
import { useI18n } from '../../i18n';
import styles from './tool-call.module.scss';

export interface ToolCallCardProps {
  sessionId: SessionId | null;
  toolCall: ToolCallState;
  onNavigate?: (path: string, line?: number | null) => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
}

export type ToolKindCategory =
  | 'read'
  | 'edit'
  | 'write'
  | 'execute'
  | 'search'
  | 'delete'
  | 'move'
  | 'fetch'
  | 'subagent'
  | 'think'
  | 'switch_mode'
  | 'other';

export type ToolKindTone = 'read' | 'edit' | 'execute' | 'search' | 'delete' | 'subagent' | 'other';

export interface ToolKindDisplayMeta {
  i18nKey: string;
  fallbackLabel: string;
  tone: ToolKindTone;
  icon: React.ReactNode;
}

export const TOOL_KIND_ORDER: readonly ToolKindCategory[] = [
  'read',
  'edit',
  'write',
  'execute',
  'search',
  'fetch',
  'delete',
  'move',
  'subagent',
  'think',
  'switch_mode',
  'other',
];

export const TOOL_KIND_META: Record<ToolKindCategory, ToolKindDisplayMeta> = {
  read: { i18nKey: 'toolKind.read', fallbackLabel: 'Read', tone: 'read', icon: <FileTextOutlined /> },
  edit: { i18nKey: 'toolKind.edit', fallbackLabel: 'Edit', tone: 'edit', icon: <EditOutlined /> },
  write: { i18nKey: 'toolKind.write', fallbackLabel: 'Write', tone: 'edit', icon: <FileAddOutlined /> },
  execute: { i18nKey: 'toolKind.execute', fallbackLabel: 'Run', tone: 'execute', icon: <CodeOutlined /> },
  search: { i18nKey: 'toolKind.search', fallbackLabel: 'Search', tone: 'search', icon: <SearchOutlined /> },
  fetch: { i18nKey: 'toolKind.fetch', fallbackLabel: 'Fetch', tone: 'search', icon: <GlobalOutlined /> },
  delete: { i18nKey: 'toolKind.delete', fallbackLabel: 'Delete', tone: 'delete', icon: <DeleteOutlined /> },
  move: { i18nKey: 'toolKind.move', fallbackLabel: 'Move', tone: 'edit', icon: <SwapOutlined /> },
  subagent: { i18nKey: 'toolKind.subagent', fallbackLabel: 'Subagent', tone: 'subagent', icon: <RobotOutlined /> },
  think: { i18nKey: 'toolKind.think', fallbackLabel: 'Think', tone: 'other', icon: <BulbOutlined /> },
  switch_mode: { i18nKey: 'toolKind.switchMode', fallbackLabel: 'Mode', tone: 'other', icon: <SyncOutlined /> },
  other: { i18nKey: 'toolKind.other', fallbackLabel: 'Tool', tone: 'other', icon: <ToolOutlined /> },
};

/**
 * Resolve a tool call into a single canonical display category shared across
 * `ToolCallCard` and `ToolCallGroup` summaries so icons, colors, and counts stay aligned.
 */
export function resolveToolCallKind(
  toolCall: Pick<ToolCallState, 'kind' | 'name' | 'rawInput'>,
): ToolKindCategory {
  const name = (toolCall.name ?? '').toLowerCase();
  if (name.includes('subagent') || name === 'invoke_subagent') return 'subagent';

  const kind = (toolCall.kind ?? '').toLowerCase();
  if (kind === 'edit') {
    return isWriteOnlyTool(toolCall.name, toolCall.rawInput) ? 'write' : 'edit';
  }
  if (
    kind === 'read' ||
    kind === 'execute' ||
    kind === 'search' ||
    kind === 'delete' ||
    kind === 'move' ||
    kind === 'fetch' ||
    kind === 'think' ||
    kind === 'switch_mode'
  ) {
    return kind;
  }

  if (name.includes('read') || name.includes('view')) return 'read';
  if (name.includes('write') || name.includes('edit') || name.includes('replace') || name.includes('patch')) {
    return isWriteOnlyTool(toolCall.name, toolCall.rawInput) ? 'write' : 'edit';
  }
  if (
    name.includes('command') ||
    name.includes('bash') ||
    name.includes('shell') ||
    name.includes('exec') ||
    name.includes('terminal')
  ) {
    return 'execute';
  }
  if (name.includes('search') || name.includes('grep') || name.includes('find')) return 'search';
  if (name.includes('delete') || name.includes('remove')) return 'delete';
  if (name.includes('move') || name.includes('rename')) return 'move';
  if (name.includes('fetch') || name.includes('http') || name.includes('web')) return 'fetch';
  return 'other';
}

export type NormalizedToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

export function normalizeToolStatus(status?: string | null): NormalizedToolStatus {
  switch (status) {
    case 'in_progress':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return status;
    default:
      return 'pending';
  }
}

const statusClass: Record<NormalizedToolStatus, string> = {
  pending: styles.acpToolCallStatusPending,
  in_progress: styles.acpToolCallStatusInProgress,
  completed: styles.acpToolCallStatusCompleted,
  failed: styles.acpToolCallStatusFailed,
  cancelled: styles.acpToolCallStatusCancelled,
};

const statusIcon: Record<NormalizedToolStatus, React.ReactNode> = {
  pending: <ClockCircleOutlined />,
  in_progress: <SyncOutlined spin />,
  completed: <CheckCircleOutlined />,
  failed: <CloseCircleOutlined />,
  cancelled: <StopOutlined />,
};

const statusMeta: Record<NormalizedToolStatus, { i18nKey: string; fallbackLabel: string }> = {
  pending: { i18nKey: 'toolStatus.pending', fallbackLabel: 'Pending' },
  in_progress: { i18nKey: 'toolStatus.inProgress', fallbackLabel: 'Running' },
  completed: { i18nKey: 'toolStatus.completed', fallbackLabel: 'Done' },
  failed: { i18nKey: 'toolStatus.failed', fallbackLabel: 'Failed' },
  cancelled: { i18nKey: 'toolStatus.cancelled', fallbackLabel: 'Cancelled' },
};

const toneClass: Record<ToolKindTone, string> = {
  read: styles.acpToolCallToneRead,
  edit: styles.acpToolCallToneEdit,
  execute: styles.acpToolCallToneExecute,
  search: styles.acpToolCallToneSearch,
  delete: styles.acpToolCallToneDelete,
  subagent: styles.acpToolCallToneSubagent,
  other: styles.acpToolCallToneOther,
};

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

function formatStructuredPayload(val: unknown): string {
  if (val == null) return '';
  if (typeof val === 'string') return stripAnsi(val);
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

interface ResolvedDiffBlock {
  itemIndex: number;
  entries: DiffEntry[];
  added: number;
  removed: number;
}

function resolveCompletedEditDiffs(toolCall: ToolCallState): Map<number, ResolvedDiffBlock> {
  const result = new Map<number, ResolvedDiffBlock>();
  if (toolCall.status !== 'completed') return result;
  if (isWriteOnlyTool(toolCall.name, toolCall.rawInput)) return result;

  const content = toolCall.content ?? [];
  if (content.length === 0) return result;
  const editActions = extractEditActionsFromRawInput(toolCall.rawInput);

  for (let i = 0; i < content.length; i++) {
    const item = content[i];
    if (item.type !== 'diff') continue;

    // Pure file creation without oldText, edit actions, or unified patch renders as a preview, not a diff.
    const hasPatch = Boolean(item.patch?.text);
    const hasOldText = item.oldText != null;
    if (!hasPatch && !hasOldText && editActions.length === 0) {
      continue;
    }

    const changes = item.changes ?? [];
    const baseEntries =
      changes.length > 0
        ? changes.map((change, changeIdx) => ({
            path: change.path ?? change.oldPath ?? item.path ?? 'diff',
            oldText: changeIdx === 0 ? (item.oldText ?? undefined) : undefined,
            newText: changeIdx === 0 ? (item.newText ?? '') : '',
            patchText: changeIdx === 0 ? item.patch?.text : undefined,
            edits: changeIdx === 0 && editActions.length > 0 ? editActions : undefined,
            fileType: change.fileType ?? undefined,
          }))
        : [
            {
              path: item.path ?? 'diff',
              oldText: item.oldText ?? undefined,
              newText: item.newText ?? '',
              patchText: item.patch?.text,
              edits: editActions.length > 0 ? editActions : undefined,
            },
          ];

    let added = 0;
    let removed = 0;
    const entries: DiffEntry[] = baseEntries.map((entry, entryIdx) => {
      const computed: ComputedDiff = getComputedDiff(
        {
          oldText: entry.oldText,
          newText: entry.newText,
          patchText: entry.patchText,
          edits: entry.edits,
        },
        item,
        `entry:${entryIdx}:${entry.path}`,
      );
      added += computed.stats.added;
      removed += computed.stats.removed;
      return {
        ...entry,
        cacheOwner: item,
        computed,
      };
    });

    result.set(i, { itemIndex: i, entries, added, removed });
  }

  return result;
}

function extractCommandString(toolCall: ToolCallState): string | null {
  const inp = asRecord(toolCall.rawInput);
  if (!inp) return null;
  for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
    if (typeof inp[key] === 'string' && inp[key].trim()) {
      return inp[key].trim();
    }
  }
  return null;
}

function extractSearchQuery(toolCall: ToolCallState): string | null {
  const inp = asRecord(toolCall.rawInput);
  if (!inp) return null;
  for (const key of ['query', 'Query', 'pattern', 'Pattern', 'regex']) {
    if (typeof inp[key] === 'string' && inp[key].trim()) {
      return inp[key].trim();
    }
  }
  return null;
}

function extractFallbackLocation(toolCall: ToolCallState): ToolCallLocation | null {
  if (toolCall.locations && toolCall.locations.length > 0) return null;
  const inp = asRecord(toolCall.rawInput);
  if (!inp) return null;
  for (const key of ['Path', 'path', 'TargetFile', 'file', 'filePath']) {
    if (typeof inp[key] === 'string' && inp[key].trim()) {
      const lineVal = inp.StartLine ?? inp.startLine ?? inp.line;
      return {
        path: inp[key].trim(),
        line: typeof lineVal === 'number' ? lineVal : null,
      };
    }
  }
  return null;
}

function LocationChip({ loc, onNavigate }: { loc: ToolCallLocation; onNavigate?: ToolCallCardProps['onNavigate'] }) {
  const basename = loc.path.replace(/\\/g, '/').split('/').pop() || loc.path;

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onNavigate?.(loc.path, loc.line);
  };

  const content = (
    <>
      <span className={styles.acpToolCallLocationIcon}><FileTextOutlined /></span>
      <span className={styles.acpToolCallLocationPath}>
        {basename}
        {loc.line != null && <span className={styles.acpToolCallLocationLine}>:{loc.line}</span>}
      </span>
    </>
  );

  if (!onNavigate) {
    return (
      <span
        className={`${styles.acpToolCallLocation} ${styles.acpToolCallLocationStatic}`}
        title={`${loc.path}${loc.line != null ? `:${loc.line}` : ''}`}
      >
        {content}
      </span>
    );
  }

  return (
    <span
      className={styles.acpToolCallLocation}
      onClick={handleClick}
      title={`${loc.path}${loc.line != null ? `:${loc.line}` : ''}`}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          onNavigate?.(loc.path, loc.line);
        }
      }}
    >
      {content}
    </span>
  );
}

export const ToolCallCard = React.memo(function ToolCallCard({
  sessionId,
  toolCall,
  onNavigate,
  expanded,
  onExpandedChange,
}: ToolCallCardProps) {
  const { t } = useI18n();
  const { copied: cmdCopied, copy: copyCmd } = useCopy();
  const hasContent = Boolean(toolCall.content && toolCall.content.length > 0);
  const terminals = useSessionTerminals(sessionId);

  const fallbackLoc = useMemo(() => extractFallbackLocation(toolCall), [toolCall]);
  const allLocations = useMemo(() => {
    if (toolCall.locations && toolCall.locations.length > 0) return toolCall.locations;
    return fallbackLoc ? [fallbackLoc] : [];
  }, [toolCall.locations, fallbackLoc]);
  const hasLocations = allLocations.length > 0;

  const kindCategory = useMemo(() => resolveToolCallKind(toolCall), [toolCall]);
  const kindMeta = TOOL_KIND_META[kindCategory];
  const kindLabel = t(kindMeta.i18nKey, kindMeta.fallbackLabel);
  const isShell = kindCategory === 'execute';
  const isSubagent = kindCategory === 'subagent';
  const isSearch = kindCategory === 'search';

  const commandStr = useMemo(() => (isShell ? extractCommandString(toolCall) : null), [isShell, toolCall]);
  const searchQuery = useMemo(() => (isSearch ? extractSearchQuery(toolCall) : null), [isSearch, toolCall]);
  const resolvedDiffs = useMemo(() => resolveCompletedEditDiffs(toolCall), [toolCall]);
  const editStats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const block of resolvedDiffs.values()) {
      added += block.added;
      removed += block.removed;
    }
    return added > 0 || removed > 0 ? { added, removed } : null;
  }, [resolvedDiffs]);
  const hasEditDiffBlocks = resolvedDiffs.size > 0;
  const normalizedStatus = normalizeToolStatus(toolCall.status);
  const statusLabel = t(statusMeta[normalizedStatus].i18nKey, statusMeta[normalizedStatus].fallbackLabel);
  const isFailed = normalizedStatus === 'failed';
  const isActiveStatus = normalizedStatus === 'in_progress' || normalizedStatus === 'pending';
  const showStatusTag = normalizedStatus !== 'completed';
  const subagentRole = useMemo(() => {
    if (!isSubagent) return null;
    const inp = asRecord(toolCall.rawInput);
    return typeof inp?.Role === 'string' ? inp.Role : typeof inp?.TypeName === 'string' ? inp.TypeName : null;
  }, [isSubagent, toolCall.rawInput]);

  const rawInputText = useMemo(() => formatStructuredPayload(toolCall.rawInput), [toolCall.rawInput]);
  const rawOutputText = useMemo(() => formatStructuredPayload(toolCall.rawOutput), [toolCall.rawOutput]);
  const hasRawData = Boolean(rawInputText || rawOutputText);
  const showRawFallback = !hasContent && hasRawData;

  return (
    <div
      className={`${styles.acpToolCall} ${toneClass[kindMeta.tone]}${
        isFailed ? ` ${styles.acpToolCallFailed}` : ''
      }${isActiveStatus ? ` ${styles.acpToolCallActive}` : ''}`}
      data-tool-kind={kindCategory}
      data-tool-status={normalizedStatus}
    >
      <button
        className={styles.acpToolCallHeader}
        onClick={() => onExpandedChange(!expanded)}
        aria-expanded={expanded}
      >
        <span
          className={`${styles.acpToolCallStatus} ${statusClass[normalizedStatus]}`}
          title={statusLabel}
          aria-label={statusLabel}
        >
          {statusIcon[normalizedStatus]}
        </span>
        <span
          className={styles.acpToolCallKind}
          title={toolCall.name ? `${kindLabel} (${toolCall.name})` : kindLabel}
        >
          <span className={styles.acpToolCallKindIcon}>{kindMeta.icon}</span>
          <span className={styles.acpToolCallKindLabel}>{kindLabel}</span>
        </span>
        <span
          className={`${styles.acpToolCallName}${isShell ? ` ${styles.acpToolCallNameMono}` : ''}`}
        >
          {toolCall.title || toolCall.name || 'Tool call'}
        </span>
        {subagentRole && (
          <span className={styles.acpToolCallBadge}>{subagentRole}</span>
        )}
        {searchQuery && (
          <span className={styles.acpToolCallBadgeMono} title={searchQuery}>
            {searchQuery.slice(0, 32)}
          </span>
        )}
        {editStats && (
          <span className={styles.acpToolCallDiffStats}>
            {editStats.added > 0 && <span className={styles.acpToolCallDiffAdd}>+{editStats.added}</span>}
            {editStats.removed > 0 && <span className={styles.acpToolCallDiffDel}>-{editStats.removed}</span>}
          </span>
        )}
        {showStatusTag && (
          <span
            className={`${styles.acpToolCallStateTag} ${
              normalizedStatus === 'in_progress'
                ? styles.acpToolCallStateTagRunning
                : normalizedStatus === 'failed'
                  ? styles.acpToolCallStateTagFailed
                  : styles.acpToolCallStateTagMuted
            }`}
          >
            {statusLabel}
          </span>
        )}
        <span className={`${styles.acpToolCallChevron}${expanded ? ` ${styles.acpToolCallChevronOpen}` : ''}`}>
          <RightOutlined />
        </span>
      </button>

      {expanded && commandStr && (
        <div className={styles.acpToolCallCmdBar}>
          <code className={styles.acpToolCallCmdText} title={commandStr}>
            $ {commandStr}
          </code>
          <button
            type="button"
            className={styles.acpToolCallCmdCopy}
            onClick={(e) => {
              e.stopPropagation();
              void copyCmd(commandStr);
            }}
            title="Copy command"
            aria-label="Copy command"
          >
            {cmdCopied ? <CheckOutlined /> : <CopyOutlined />}
          </button>
        </div>
      )}

      {expanded && hasLocations && (
        <div className={styles.acpToolCallLocations}>
          {allLocations.map((loc, i) => (
            <LocationChip key={`${loc.path}:${loc.line ?? ''}-${i}`} loc={loc} onNavigate={onNavigate} />
          ))}
        </div>
      )}

      {expanded && (hasContent || showRawFallback) && (
        <div
          className={`${styles.acpToolCallBody}${
            hasEditDiffBlocks && !showRawFallback ? ` ${styles.acpToolCallBodyDiff}` : ''
          }`}
        >
          {hasContent && toolCall.content!.map((item, i) => {
            switch (item.type) {
              case 'content': {
                return item.content.type === 'text' ? (
                  <pre
                    key={i}
                    className={`${styles.acpToolCallContentText}${
                      isFailed ? ` ${styles.acpToolCallContentTextError}` : ''
                    }`}
                  >
                    {stripAnsi(item.content.text)}
                  </pre>
                ) : null;
              }
              case 'diff': {
                if (toolCall.status !== 'completed') {
                  return null;
                }
                const resolved = resolvedDiffs.get(i);
                if (resolved) {
                  return (
                    <DiffView
                      key={i}
                      embedded
                      diffs={resolved.entries}
                      onNavigate={onNavigate}
                    />
                  );
                }
                // Write-only / new-file creation: render a clean code preview instead of a fake diff.
                const previewText = item.newText ?? '';
                if (!previewText) return null;
                const previewPath = item.path ?? 'file';
                const previewBasename = previewPath.replace(/\\/g, '/').split('/').pop() || previewPath;
                const lineCount = previewText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
                return (
                  <div key={i} className={styles.acpToolCallFilePreview}>
                    <div className={styles.acpToolCallFilePreviewHeader}>
                      <span className={styles.acpToolCallFilePreviewName} title={previewPath}>
                        {previewBasename}
                      </span>
                      <span className={styles.acpToolCallFilePreviewMeta}>
                        {lineCount} {lineCount === 1 ? 'line' : 'lines'}
                      </span>
                    </div>
                    <pre className={styles.acpToolCallFilePreviewCode}>{previewText}</pre>
                  </div>
                );
              }
              case 'terminal': {
                const terminalId = item.terminalId;
                const terminal = terminals.find((entry) => entry.terminalId === terminalId);
                const rawOut = terminal?.outputBytes
                  ? new TextDecoder().decode(terminal.outputBytes)
                  : (terminal?.outputChunks ?? []).join('');
                return (
                  <pre key={i} className={styles.acpToolCallContentText} data-terminal-id={terminalId}>
                    {stripAnsi(rawOut)}
                  </pre>
                );
              }
              default:
                return null;
            }
          })}

          {showRawFallback && (
            <div className={styles.acpToolCallRawBlock}>
              {rawInputText && (
                <div className={styles.acpToolCallRawSection}>
                  <div className={styles.acpToolCallRawLabel}>Input</div>
                  <pre className={styles.acpToolCallContentText}>{rawInputText}</pre>
                </div>
              )}
              {rawOutputText && (
                <div className={styles.acpToolCallRawSection}>
                  <div className={styles.acpToolCallRawLabel}>Output</div>
                  <pre className={styles.acpToolCallContentText}>{rawOutputText}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
