import React, { useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import styles from './turn-navigator.module.scss';

export interface TurnNavigatorEntry {
  index: number;
  userPreview: string;
  agentPreview: string;
  hasError?: boolean;
}

export interface TurnNavigatorProps {
  entries: TurnNavigatorEntry[];
  activeIndex: number | null;
  onJump: (roundIndex: number) => void;
}

export const TurnNavigator = React.memo(function TurnNavigator({
  entries,
  activeIndex,
  onJump,
}: TurnNavigatorProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  // If there are very many turns (> 48), sample evenly while always keeping first, last, and active.
  const displayed = useMemo(() => {
    if (entries.length <= 48) return entries;
    const step = (entries.length - 1) / 47;
    const picked = new Set<number>([0, entries.length - 1]);
    if (activeIndex !== null && activeIndex >= 0 && activeIndex < entries.length) {
      picked.add(activeIndex);
    }
    for (let i = 0; i < 48; i++) {
      picked.add(Math.round(i * step));
    }
    return Array.from(picked)
      .sort((a, b) => a - b)
      .map((idx) => entries[idx]);
  }, [entries, activeIndex]);

  if (entries.length < 2) return null;

  const hoveredEntry = hoveredIdx !== null ? entries[hoveredIdx] : null;

  return (
    <nav
      className={styles.acpTurnNav}
      aria-label={isZh ? '对话轮次导航' : 'Conversation turn navigator'}
      onMouseLeave={() => setHoveredIdx(null)}
    >
      <div className={styles.acpTurnNavRail}>
        {displayed.map((entry) => {
          const isActive = activeIndex === entry.index;
          const isHovered = hoveredIdx === entry.index;
          return (
            <button
              key={entry.index}
              type="button"
              className={`${styles.acpTurnNavTick}${
                isActive ? ` ${styles.acpTurnNavTickActive}` : ''
              }${isHovered ? ` ${styles.acpTurnNavTickHovered}` : ''}${
                entry.hasError ? ` ${styles.acpTurnNavTickError}` : ''
              }`}
              onMouseEnter={() => setHoveredIdx(entry.index)}
              onFocus={() => setHoveredIdx(entry.index)}
              onBlur={() => setHoveredIdx((cur) => (cur === entry.index ? null : cur))}
              onClick={() => onJump(entry.index)}
              aria-label={
                isZh
                  ? `跳转到第 ${entry.index + 1} 轮：${entry.userPreview}`
                  : `Jump to turn ${entry.index + 1}: ${entry.userPreview}`
              }
            >
              <span className={styles.acpTurnNavBar} />
            </button>
          );
        })}
      </div>
      {hoveredEntry && (
        <div className={styles.acpTurnNavTooltip} role="tooltip">
          <div className={styles.acpTurnNavTooltipHead}>
            {isZh
              ? `第 ${hoveredEntry.index + 1} / ${entries.length} 轮`
              : `Turn ${hoveredEntry.index + 1} / ${entries.length}`}
          </div>
          {hoveredEntry.userPreview && (
            <div className={styles.acpTurnNavTooltipUser}>{hoveredEntry.userPreview}</div>
          )}
          {hoveredEntry.agentPreview && (
            <div className={styles.acpTurnNavTooltipAgent}>{hoveredEntry.agentPreview}</div>
          )}
        </div>
      )}
    </nav>
  );
});
