import React, { useMemo } from 'react';
import {
  FileTextOutlined,
  EditOutlined,
  DeleteOutlined,
  InboxOutlined,
  SearchOutlined,
  ThunderboltOutlined,
  BulbOutlined,
  GlobalOutlined,
  SyncOutlined,
  ToolOutlined,
  RightOutlined,
  CopyOutlined,
  CheckOutlined,
  RobotOutlined,
} from '@ant-design/icons';
import type { ToolCallState, SessionId } from '@acp-components/core';
import type { ToolCallLocation } from '@acp-components/core';
import { DiffView } from '../diff-view';
import { useSessionTerminals } from '../../hooks/useSession';
import { useCopy } from '../../hooks/useCopy';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import styles from './tool-call.module.scss';

export interface ToolCallCardProps {
  sessionId: SessionId | null;
  toolCall: ToolCallState;
  onNavigate?: (path: string, line?: number | null) => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
}

const statusClass: Record<string, string> = {
  pending: styles.acpToolCallStatusPending,
  in_progress: styles.acpToolCallStatusInProgress,
  completed: styles.acpToolCallStatusCompleted,
  failed: styles.acpToolCallStatusFailed,
};

const kindIcon: Record<string, React.ReactNode> = {
  read: <FileTextOutlined />,
  edit: <EditOutlined />,
  delete: <DeleteOutlined />,
  move: <InboxOutlined />,
  search: <SearchOutlined />,
  execute: <ThunderboltOutlined />,
  think: <BulbOutlined />,
  fetch: <GlobalOutlined />,
  switch_mode: <SyncOutlined />,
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

function computeEditStats(toolCall: ToolCallState): { added: number; removed: number } | null {
  let added = 0;
  let removed = 0;
  let found = false;

  for (const item of toolCall.content ?? []) {
    if (item.type === 'diff') {
      if (item.patch?.text) {
        found = true;
        for (const line of item.patch.text.split('\n')) {
          if (line.startsWith('+') && !line.startsWith('+++')) added++;
          else if (line.startsWith('-') && !line.startsWith('---')) removed++;
        }
      } else if (item.oldText != null || item.newText != null) {
        found = true;
        const oldLines = item.oldText ? item.oldText.split('\n').length : 0;
        const newLines = item.newText ? item.newText.split('\n').length : 0;
        if (newLines >= oldLines) {
          added += newLines - oldLines;
        } else {
          removed += oldLines - newLines;
        }
      }
    }
  }

  if (!found) {
    const inp = asRecord(toolCall.rawInput);
    if (inp) {
      if (typeof inp.Target === 'string' || typeof inp.Replacement === 'string') {
        found = true;
        removed += typeof inp.Target === 'string' && inp.Target ? inp.Target.split('\n').length : 0;
        added += typeof inp.Replacement === 'string' && inp.Replacement ? inp.Replacement.split('\n').length : 0;
      } else if (Array.isArray(inp.Edits)) {
        found = true;
        for (const e of inp.Edits) {
          const rec = asRecord(e);
          if (!rec) continue;
          if (typeof rec.Target === 'string' && rec.Target) removed += rec.Target.split('\n').length;
          if (typeof rec.Replacement === 'string' && rec.Replacement) added += rec.Replacement.split('\n').length;
        }
      } else if (typeof inp.Content === 'string') {
        found = true;
        added += inp.Content ? inp.Content.split('\n').length : 0;
      }
    }
  }

  return found && (added > 0 || removed > 0) ? { added, removed } : null;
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
  const workDetailsMode = workbenchUiStore((s) => s.workDetailsMode);
  const { copied: cmdCopied, copy: copyCmd } = useCopy();
  const hasContent = Boolean(toolCall.content && toolCall.content.length > 0);
  const terminals = useSessionTerminals(sessionId);

  const fallbackLoc = useMemo(() => extractFallbackLocation(toolCall), [toolCall]);
  const allLocations = useMemo(() => {
    if (toolCall.locations && toolCall.locations.length > 0) return toolCall.locations;
    return fallbackLoc ? [fallbackLoc] : [];
  }, [toolCall.locations, fallbackLoc]);
  const hasLocations = allLocations.length > 0;

  const toolNameLower = (toolCall.name ?? '').toLowerCase();
  const isShell = toolCall.kind === 'execute' || toolNameLower.includes('command') || toolNameLower.includes('bash') || toolNameLower.includes('shell');
  const isSubagent = toolNameLower.includes('subagent') || toolNameLower === 'invoke_subagent';
  const isSearch = toolCall.kind === 'search' || toolNameLower.includes('search') || toolNameLower.includes('grep') || toolNameLower.includes('find');

  const commandStr = useMemo(() => (isShell ? extractCommandString(toolCall) : null), [isShell, toolCall]);
  const searchQuery = useMemo(() => (isSearch ? extractSearchQuery(toolCall) : null), [isSearch, toolCall]);
  const editStats = useMemo(() => computeEditStats(toolCall), [toolCall]);
  const subagentRole = useMemo(() => {
    if (!isSubagent) return null;
    const inp = asRecord(toolCall.rawInput);
    return typeof inp?.Role === 'string' ? inp.Role : typeof inp?.TypeName === 'string' ? inp.TypeName : null;
  }, [isSubagent, toolCall.rawInput]);

  const rawInputText = useMemo(() => formatStructuredPayload(toolCall.rawInput), [toolCall.rawInput]);
  const rawOutputText = useMemo(() => formatStructuredPayload(toolCall.rawOutput), [toolCall.rawOutput]);
  const hasRawData = Boolean(rawInputText || rawOutputText);
  const showRawFallback = (!hasContent && hasRawData) || (workDetailsMode === 'verbose' && hasRawData);

  return (
    <div className={styles.acpToolCall}>
      <button
        className={styles.acpToolCallHeader}
        onClick={() => onExpandedChange(!expanded)}
        aria-expanded={expanded}
      >
        <span className={`${styles.acpToolCallStatus} ${statusClass[String(toolCall.status)] || ''}`} />
        <span className={styles.acpToolCallKind} title={(toolCall.kind || toolCall.name) ?? undefined}>
          {isSubagent ? <RobotOutlined /> : (toolCall.kind && kindIcon[toolCall.kind]) || <ToolOutlined />}
        </span>
        <span className={styles.acpToolCallName}>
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
        <div className={styles.acpToolCallBody}>
          {hasContent && toolCall.content!.map((item, i) => {
            switch (item.type) {
              case 'content': {
                return item.content.type === 'text' ? (
                  <pre key={i} className={styles.acpToolCallContentText}>
                    {stripAnsi(item.content.text)}
                  </pre>
                ) : null;
              }
              case 'diff': {
                const d = item;
                type DiffItem = {
                  path: string;
                  oldText?: string;
                  newText: string;
                  fileType?: string;
                };
                const changes = d.changes ?? [];
                const diffItems: DiffItem[] = changes.length > 0
                  ? changes.map((change) => ({
                    path: change.path ?? change.oldPath ?? 'unknown path',
                    newText: '',
                    fileType: change.fileType ?? undefined,
                  }))
                  : d.path
                    ? [{ path: d.path, oldText: d.oldText ?? undefined, newText: d.newText ?? '' }]
                    : [{ path: 'diff', newText: '' }];
                return (
                  <DiffView
                    key={i}
                    diffs={diffItems.map((change, changeIndex) => ({
                      path: change.path,
                      oldText: 'oldText' in change ? change.oldText : undefined,
                      newText: change.newText,
                      patchText: changeIndex === 0 ? d.patch?.text : undefined,
                      fileType: change.fileType,
                    }))}
                  />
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
