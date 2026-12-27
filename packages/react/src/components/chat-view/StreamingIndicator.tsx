import React, { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import styles from './chat-view.module.scss';

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export interface StreamingIndicatorProps {
  showElapsed?: boolean;
  label?: string;
  hint?: string;
}

export function StreamingIndicator({
  showElapsed = true,
  label,
  hint,
}: StreamingIndicatorProps) {
  const { t } = useI18n();
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!showElapsed) return;
    setElapsedSec(0);
    const start = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [showElapsed, label]);

  const text = label || t('streaming.generating');

  return (
    <div
      className={`${styles.acpStreamingIndicator}${label ? ` ${styles.acpStreamingIndicatorCustom}` : ''}`}
      aria-label={label || t('streaming.ariaLabel')}
      role="status"
    >
      <span>{text}</span>
      <span className={styles.acpStreamingIndicatorDots}>
        <span className={styles.acpStreamingIndicatorDot} />
        <span className={styles.acpStreamingIndicatorDot} />
        <span className={styles.acpStreamingIndicatorDot} />
      </span>
      {showElapsed && elapsedSec >= 1 && (
        <span className={styles.acpStreamingIndicatorElapsed}>{formatElapsed(elapsedSec)}</span>
      )}
      {hint && <span className={styles.acpStreamingIndicatorHint}>{hint}</span>}
    </div>
  );
}
