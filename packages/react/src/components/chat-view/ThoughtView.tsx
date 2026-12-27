import React, { useEffect, useMemo, useRef } from 'react';
import { RightOutlined } from '@ant-design/icons';
import type { ContentBlock } from '@acp-components/core';
import { Markdown } from '../markdown';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { useI18n } from '../../i18n';
import styles from './thought-view.module.scss';

export interface ThoughtViewProps {
  thought: ContentBlock[];
  isStreaming: boolean;
  expanded?: boolean;
  onExpandedChange: (expanded: boolean) => void;
}

function renderThoughtBlock(block: ContentBlock): React.ReactNode {
  switch (block.type) {
    case 'text':
      return <Markdown>{(block as { text: string }).text}</Markdown>;
    case 'resource':
    case 'resource_link':
      return null;
    default:
      return null;
  }
}

export const ThoughtView = React.memo(function ThoughtView({ thought, isStreaming, expanded, onExpandedChange }: ThoughtViewProps) {
  const { t } = useI18n();
  const workDetailsMode = workbenchUiStore((s) => s.workDetailsMode);
  const prevStreamingRef = useRef(false);

  // Auto-expand during streaming, auto-collapse when streaming ends (unless detailed/verbose).
  useEffect(() => {
    if (isStreaming && !prevStreamingRef.current) {
      if (workDetailsMode !== 'compact') {
        onExpandedChange(true);
      }
    } else if (!isStreaming && prevStreamingRef.current) {
      if (workDetailsMode === 'compact' || workDetailsMode === 'standard') {
        onExpandedChange(false);
      }
    }
    prevStreamingRef.current = isStreaming;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStreaming, workDetailsMode]);

  const effectiveExpanded = expanded ?? workDetailsMode === 'verbose';

  const firstLinePreview = useMemo(() => {
    for (const block of thought) {
      if (block.type === 'text') {
        const line = (block as { text: string }).text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean);
        if (line) return line.slice(0, 120);
      }
    }
    return '';
  }, [thought]);

  const hasContent = thought.length > 0 && thought.some(
    (b) => b.type === 'text' && (b as { text: string }).text.length > 0
  );

  return (
    <div className={styles.acpThoughtView}>
      <button
        className={styles.acpThoughtViewHeader}
        onClick={() => onExpandedChange(!effectiveExpanded)}
        aria-expanded={effectiveExpanded}
      >
        <span className={`${styles.acpThoughtViewChevron}${effectiveExpanded ? ` ${styles.acpThoughtViewChevronOpen}` : ''}`}>
          <RightOutlined />
        </span>
        <span className={styles.acpThoughtViewLabel}>
          {isStreaming ? t('thought.thinking') : t('thought.title')}
        </span>
        {!effectiveExpanded && workDetailsMode !== 'compact' && firstLinePreview && (
          <span className={styles.acpThoughtViewPreview}>{firstLinePreview}</span>
        )}
        {isStreaming && <span className={styles.acpThoughtViewSpinner} />}
      </button>
      {effectiveExpanded && hasContent && (
        <div className={styles.acpThoughtViewBody}>
          {thought.map((block, i) => (
            <React.Fragment key={i}>{renderThoughtBlock(block)}</React.Fragment>
          ))}
        </div>
      )}
      {effectiveExpanded && isStreaming && !hasContent && (
        <div className={styles.acpThoughtViewBody}>
          <span className={styles.acpThoughtViewEmpty}>{t('thought.reasoning')}</span>
        </div>
      )}
    </div>
  );
});
