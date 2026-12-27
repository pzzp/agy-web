import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircleOutlined,
  SyncOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  MinusCircleOutlined,
  RightOutlined,
} from '@ant-design/icons';
import type { PlanEntry } from '@acp-components/core';
import { useI18n } from '../../i18n';
import styles from './plan-view.module.scss';

export interface PlanViewProps {
  entries: PlanEntry[];
  isStreaming: boolean;
}

const statusIcon: Record<string, React.ReactNode> = {
  pending: <CheckCircleOutlined />,
  in_progress: <SyncOutlined spin />,
  completed: <CheckCircleFilled />,
  failed: <CloseCircleFilled />,
  skipped: <MinusCircleOutlined />,
};

const statusClass: Record<string, string> = {
  pending: styles.acpPlanItemStatusPending,
  in_progress: styles.acpPlanItemStatusInProgress,
  completed: styles.acpPlanItemStatusCompleted,
  failed: styles.acpPlanItemStatusPending,
  skipped: styles.acpPlanItemStatusPending,
};

const priorityClass: Record<string, string> = {
  high: styles.acpPlanItemHigh,
  medium: styles.acpPlanItemMedium,
  low: styles.acpPlanItemLow,
};

export function PlanView({ entries, isStreaming }: PlanViewProps) {
  const hasActive = entries.some((e) => e.status === 'in_progress' || e.status === 'pending');
  const [expanded, setExpanded] = useState(hasActive);
  const prevHasActive = useRef(hasActive);
  const { t } = useI18n();

  useEffect(() => {
    if (hasActive && !prevHasActive.current) {
      setExpanded(true);
    } else if (!hasActive && prevHasActive.current) {
      setExpanded(false);
    }
    prevHasActive.current = hasActive;
  }, [hasActive]);

  if (entries.length === 0) return null;

  const completedCount = entries.filter((e) => e.status === 'completed').length;
  const inProgressCount = entries.filter((e) => e.status === 'in_progress').length;

  return (
    <div className={`${styles.acpPlanView}${isStreaming ? ` ${styles.acpPlanViewStreaming}` : ''}`}>
      <button
        className={styles.acpPlanViewHeader}
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
      >
        <span className={`${styles.acpPlanViewChevron}${expanded ? ` ${styles.acpPlanViewChevronOpen}` : ''}`}>
          <RightOutlined />
        </span>
        <span className={styles.acpPlanViewLabel}>
          {isStreaming ? t('plan.planning') : t('plan.title')}
        </span>
        <span className={styles.acpPlanViewProgress}>
          {completedCount}/{entries.length}
        </span>
        {inProgressCount > 0 && <span className={styles.acpPlanViewSpinner} />}
      </button>
      {expanded && (
        <div className={styles.acpPlanViewBody}>
          <ol className={styles.acpPlanList}>
            {entries.map((entry, i) => (
              <li key={i} className={`${styles.acpPlanItem} ${priorityClass[entry.priority] ?? ''}`}>
                <span className={`${styles.acpPlanItemStatus} ${statusClass[entry.status] ?? ''}`}>
                  {statusIcon[entry.status] ?? statusIcon['pending']}
                </span>
                <span className={`${styles.acpPlanItemContent}${entry.status === 'completed' ? ` ${styles.acpPlanItemContentDone}` : ''}`}>
                  {entry.content}
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
