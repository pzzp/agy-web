import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileTextOutlined } from '@ant-design/icons';
import { useI18n } from '../../i18n';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import {
  buildSplitRows,
  getComputedDiff,
  type ComputedDiff,
  type DiffHunk,
  type DiffLine,
  type DiffViewMode,
  type EditAction,
} from './diffEngine';
import styles from './diff-view.module.scss';

export interface DiffEntry {
  path: string;
  oldText?: string;
  newText: string;
  patchText?: string;
  edits?: readonly EditAction[];
  fileType?: string;
  /** Optional stable owner object for O(1) WeakMap diff cache lookup. */
  cacheOwner?: object;
  /** Optional precomputed diff (avoids redundant lookup when caller already computed stats). */
  computed?: ComputedDiff;
}

export interface DiffViewProps {
  diffs?: DiffEntry[];
  /** Compact embedded mode inside ToolCallCard (places mode switch in the file bar). */
  embedded?: boolean;
  /** Optional handler invoked when clicking a filename or line number. */
  onNavigate?: (path: string, line?: number | null) => void;
  /** Controlled layout mode override; defaults to workbenchUiStore.diffViewMode. */
  viewMode?: DiffViewMode;
  onViewModeChange?: (mode: DiffViewMode) => void;
}

/** Container width threshold (px) above which `auto` mode switches to side-by-side Split view. */
export const DIFF_SPLIT_MIN_WIDTH_PX = 720;

function getBasename(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || filePath;
}

function renderLineCode(line: DiffLine): React.ReactNode {
  if (!line.spans || line.spans.length === 0) {
    return line.text || ' ';
  }
  const highlightCls =
    line.type === 'add' ? styles.acpDiffInlineAdd : styles.acpDiffInlineDel;
  return line.spans.map((span, idx) =>
    span.changed ? (
      <span key={idx} className={highlightCls}>
        {span.text}
      </span>
    ) : (
      <React.Fragment key={idx}>{span.text}</React.Fragment>
    ),
  );
}

function formatHunkRange(hunk: DiffHunk): string | null {
  if (hunk.oldStart !== null && hunk.newStart !== null) {
    return `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
  }
  if (hunk.oldStart !== null) {
    return `@@ -${hunk.oldStart},${hunk.oldCount} @@`;
  }
  return null;
}

interface ModeToggleProps {
  mode: DiffViewMode;
  effectiveLayout: 'split' | 'unified';
  onChange: (mode: DiffViewMode) => void;
}

function DiffModeToggle({ mode, effectiveLayout, onChange }: ModeToggleProps) {
  const { t } = useI18n();
  const autoTitle =
    effectiveLayout === 'split' ? t('diff.modeAutoSplitHint') : t('diff.modeAutoUnifiedHint');

  return (
    <div
      className={styles.acpDiffModeToggle}
      role="group"
      aria-label={t('diff.title')}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={`${styles.acpDiffModeBtn}${mode === 'auto' ? ` ${styles.acpDiffModeBtnActive}` : ''}`}
        aria-pressed={mode === 'auto'}
        title={autoTitle}
        onClick={() => onChange('auto')}
      >
        {t('diff.modeAuto')}
      </button>
      <button
        type="button"
        className={`${styles.acpDiffModeBtn}${mode === 'split' ? ` ${styles.acpDiffModeBtnActive}` : ''}`}
        aria-pressed={mode === 'split'}
        onClick={() => onChange('split')}
      >
        {t('diff.modeSplit')}
      </button>
      <button
        type="button"
        className={`${styles.acpDiffModeBtn}${mode === 'unified' ? ` ${styles.acpDiffModeBtnActive}` : ''}`}
        aria-pressed={mode === 'unified'}
        onClick={() => onChange('unified')}
      >
        {t('diff.modeUnified')}
      </button>
    </div>
  );
}

interface HunkViewProps {
  hunk: DiffHunk;
  hunkIndex: number;
  layout: 'split' | 'unified';
  filePath: string;
  onNavigate?: (path: string, line?: number | null) => void;
}

function DiffHunkBlock({ hunk, hunkIndex, layout, filePath, onNavigate }: HunkViewProps) {
  const { t } = useI18n();
  const hasLineNumbers = useMemo(
    () => hunk.lines.some((l) => l.oldLine !== null || l.newLine !== null),
    [hunk.lines],
  );
  const splitRows = useMemo(
    () => (layout === 'split' ? buildSplitRows(hunk.lines) : null),
    [layout, hunk.lines],
  );
  const rangeText = formatHunkRange(hunk);
  const showHunkHeader = Boolean(hunk.occurrences || rangeText || hunkIndex > 0);

  const renderLineNum = (num: number | null, side: 'old' | 'new') => {
    if (num === null) {
      return <span className={styles.acpDiffLineNo} aria-hidden="true" />;
    }
    if (!onNavigate) {
      return <span className={styles.acpDiffLineNo}>{num}</span>;
    }
    return (
      <button
        type="button"
        className={`${styles.acpDiffLineNo} ${styles.acpDiffLineNoBtn}`}
        title={`${filePath}:${num}`}
        onClick={(e) => {
          e.stopPropagation();
          onNavigate(filePath, num);
        }}
        data-side={side}
      >
        {num}
      </button>
    );
  };

  return (
    <div className={styles.acpDiffHunkBlock}>
      {showHunkHeader && (
        <div className={styles.acpDiffHunkHeader}>
          {hunk.occurrences ? (
            <span className={styles.acpDiffHunkOccurrences}>
              <span>{t('diff.occurrences', { count: hunk.occurrences.count })}</span>
              {hunk.occurrences.lines.length > 0 && (
                <span className={styles.acpDiffHunkLineRefs}>
                  {hunk.occurrences.lines.slice(0, 8).map((ln, idx) =>
                    onNavigate ? (
                      <button
                        key={`${ln}-${idx}`}
                        type="button"
                        className={styles.acpDiffHunkLineChip}
                        onClick={(e) => {
                          e.stopPropagation();
                          onNavigate(filePath, ln);
                        }}
                      >
                        L{ln}
                      </button>
                    ) : (
                      <span key={`${ln}-${idx}`} className={styles.acpDiffHunkLineChipStatic}>
                        L{ln}
                      </span>
                    ),
                  )}
                  {hunk.occurrences.count > 8 && (
                    <span className={styles.acpDiffHunkLineMore}>
                      +{hunk.occurrences.count - 8}
                    </span>
                  )}
                </span>
              )}
            </span>
          ) : (
            <span className={styles.acpDiffHunkRange}>{rangeText ?? '···'}</span>
          )}
        </div>
      )}

      {layout === 'split' && splitRows ? (
        <div className={styles.acpDiffSplitGrid}>
          {splitRows.map((row, rIdx) => {
            const left = row.left;
            const right = row.right;
            const leftCls = !left
              ? styles.acpDiffCellEmpty
              : left.type === 'remove'
                ? styles.acpDiffCellDel
                : styles.acpDiffCellContext;
            const rightCls = !right
              ? styles.acpDiffCellEmpty
              : right.type === 'add'
                ? styles.acpDiffCellAdd
                : styles.acpDiffCellContext;

            return (
              <div key={rIdx} className={styles.acpDiffSplitRow}>
                <div
                  className={`${styles.acpDiffSplitCell} ${styles.acpDiffSplitCellLeft} ${leftCls}`}
                >
                  {hasLineNumbers && renderLineNum(left?.oldLine ?? null, 'old')}
                  <span className={styles.acpDiffSign} aria-hidden="true">
                    {left?.type === 'remove' ? '-' : ' '}
                  </span>
                  <span className={styles.acpDiffCode}>
                    {left ? renderLineCode(left) : ' '}
                  </span>
                </div>
                <div
                  className={`${styles.acpDiffSplitCell} ${styles.acpDiffSplitCellRight} ${rightCls}`}
                >
                  {hasLineNumbers && renderLineNum(right?.newLine ?? null, 'new')}
                  <span className={styles.acpDiffSign} aria-hidden="true">
                    {right?.type === 'add' ? '+' : ' '}
                  </span>
                  <span className={styles.acpDiffCode}>
                    {right ? renderLineCode(right) : ' '}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className={styles.acpDiffUnifiedList}>
          {hunk.lines.map((line, lIdx) => {
            const rowCls =
              line.type === 'add'
                ? styles.acpDiffCellAdd
                : line.type === 'remove'
                  ? styles.acpDiffCellDel
                  : styles.acpDiffCellContext;
            const sign = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
            return (
              <div key={lIdx} className={`${styles.acpDiffUnifiedRow} ${rowCls}`}>
                {hasLineNumbers && (
                  <>
                    {renderLineNum(line.oldLine, 'old')}
                    {renderLineNum(line.newLine, 'new')}
                  </>
                )}
                <span className={styles.acpDiffSign} aria-hidden="true">
                  {sign}
                </span>
                <span className={styles.acpDiffCode}>{renderLineCode(line)}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function DiffView({
  diffs = [],
  embedded = false,
  onNavigate,
  viewMode,
  onViewModeChange,
}: DiffViewProps) {
  const { t } = useI18n();
  const storeMode = workbenchUiStore((s) => s.diffViewMode);
  const setStoreMode = workbenchUiStore((s) => s.setDiffViewMode);
  const activeMode = viewMode ?? storeMode;
  const handleModeChange = onViewModeChange ?? setStoreMode;

  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024,
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = (w: number) => {
      if (w > 0) {
        setContainerWidth((prev) => (Math.abs(prev - w) >= 2 ? w : prev));
      }
    };
    measure(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) measure(entry.contentRect.width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const effectiveLayout: 'split' | 'unified' =
    activeMode === 'auto'
      ? containerWidth >= DIFF_SPLIT_MIN_WIDTH_PX
        ? 'split'
        : 'unified'
      : activeMode;

  const resolvedDiffs = useMemo(
    () =>
      diffs.map((entry, idx) => ({
        entry,
        computed:
          entry.computed ??
          getComputedDiff(
            {
              oldText: entry.oldText,
              newText: entry.newText,
              patchText: entry.patchText,
              edits: entry.edits,
            },
            entry.cacheOwner,
            `diff:${idx}:${entry.path}`,
          ),
      })),
    [diffs],
  );

  if (diffs.length === 0) {
    return (
      <div
        ref={containerRef}
        className={`${styles.acpDiffView}${embedded ? ` ${styles.acpDiffViewEmbedded}` : ''}`}
        data-diff-layout={effectiveLayout}
      >
        {!embedded && <div className={styles.acpDiffViewHeader}>{t('diff.title')}</div>}
        <div className={styles.acpDiffViewEmptyState}>{t('diff.emptyState')}</div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`${styles.acpDiffView}${embedded ? ` ${styles.acpDiffViewEmbedded}` : ''}`}
      data-diff-layout={effectiveLayout}
    >
      {!embedded && (
        <div className={styles.acpDiffViewHeader}>
          <span className={styles.acpDiffViewTitle}>{t('diff.title')}</span>
          <DiffModeToggle
            mode={activeMode}
            effectiveLayout={effectiveLayout}
            onChange={handleModeChange}
          />
        </div>
      )}

      <div className={styles.acpDiffViewContent}>
        {resolvedDiffs.map(({ entry, computed }, i) => {
          const basename = getBasename(entry.path);
          const firstLine =
            computed.hunks[0]?.newStart ??
            computed.hunks[0]?.oldStart ??
            computed.hunks[0]?.occurrences?.lines[0] ??
            null;

          return (
            <div key={`${entry.path}-${i}`} className={styles.acpDiffViewFile}>
              <div className={styles.acpDiffViewFileBar}>
                <div className={styles.acpDiffViewFileMeta}>
                  {onNavigate ? (
                    <button
                      type="button"
                      className={styles.acpDiffViewFilenameBtn}
                      title={entry.path}
                      onClick={(e) => {
                        e.stopPropagation();
                        onNavigate(entry.path, firstLine);
                      }}
                    >
                      <FileTextOutlined className={styles.acpDiffViewFileIcon} />
                      <span className={styles.acpDiffViewFilenameText}>{basename}</span>
                    </button>
                  ) : (
                    <span className={styles.acpDiffViewFilenameStatic} title={entry.path}>
                      <FileTextOutlined className={styles.acpDiffViewFileIcon} />
                      <span className={styles.acpDiffViewFilenameText}>{basename}</span>
                    </span>
                  )}

                  {(computed.stats.added > 0 || computed.stats.removed > 0) && (
                    <span className={styles.acpDiffViewStats}>
                      {computed.stats.added > 0 && (
                        <span className={styles.acpDiffViewStatAdd}>
                          +{computed.stats.added}
                        </span>
                      )}
                      {computed.stats.removed > 0 && (
                        <span className={styles.acpDiffViewStatDel}>
                          -{computed.stats.removed}
                        </span>
                      )}
                    </span>
                  )}
                </div>

                {embedded && i === 0 && (
                  <DiffModeToggle
                    mode={activeMode}
                    effectiveLayout={effectiveLayout}
                    onChange={handleModeChange}
                  />
                )}
              </div>

              {entry.fileType && entry.fileType !== 'text' && (
                <div className={styles.acpDiffViewNotice}>{entry.fileType}</div>
              )}

              {computed.truncated && (
                <div className={styles.acpDiffViewNotice}>{t('diff.truncatedNotice')}</div>
              )}

              {computed.hunks.length > 0 ? (
                <div className={styles.acpDiffViewBody}>
                  {computed.hunks.map((hunk, hi) => (
                    <DiffHunkBlock
                      key={hi}
                      hunk={hunk}
                      hunkIndex={hi}
                      layout={effectiveLayout}
                      filePath={entry.path}
                      onNavigate={onNavigate}
                    />
                  ))}
                </div>
              ) : (
                <div className={styles.acpDiffViewNotice}>{t('diff.noChanges')}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
