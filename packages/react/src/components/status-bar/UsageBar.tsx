import React, { useContext, useEffect, useRef, useState } from 'react';
import { CompressOutlined } from '@ant-design/icons';
import { useSessionUsage } from '../../hooks/useSession';
import type { SessionId } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import type { HostSessionUsage } from '../../context/PlatformContext';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { showToast } from '../../hooks/useToast';
import { useI18n } from '../../i18n';
import styles from './usage-bar.module.scss';

export interface UsageBarProps {
  sessionId: SessionId | null;
  readOnly?: boolean;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

// Ring geometry constants
const RING_RADIUS = 9;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const SVG_SIZE = 24;

export function UsageBar({ sessionId, readOnly = false }: UsageBarProps) {
  const usage = useSessionUsage(sessionId);
  const platform = useContext(PlatformContext);
  const { t, i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [detail, setDetail] = useState<HostSessionUsage | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDetail(null);
    setPopoverOpen(false);
  }, [sessionId]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPopoverOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopoverOpen(false);
    };
    const onViewChange = () => setPopoverOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('acp:view-change', onViewChange);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('acp:view-change', onViewChange);
    };
  }, [popoverOpen]);

  useEffect(() => {
    if (!popoverOpen || !sessionId || !platform?.sessionInspector) return;
    let cancelled = false;
    void platform.sessionInspector
      .getRuntime(sessionId)
      .then((info) => {
        if (!cancelled && info.usage) setDetail(info.usage);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [popoverOpen, sessionId, platform?.sessionInspector]);

  if (!sessionId || !usage) return null;

  const pct = usage.size > 0 ? Math.min((usage.used / usage.size) * 100, 100) : 0;
  const pctRounded = Math.round(pct);
  const offset = RING_CIRCUMFERENCE * (1 - pct / 100);

  const colorClass = pct > 80 ? styles.acpUsageBarRingFillHigh
    : pct > 50 ? styles.acpUsageBarRingFillMedium
    : styles.acpUsageBarRingFillLow;

  const titleHint =
    pct >= 75
      ? isZh
        ? `上下文已使用 ${pctRounded}%（${formatTokens(usage.used)} / ${formatTokens(usage.size)}），点击查看详情或运行 /compact`
        : `Context at ${pctRounded}% (${formatTokens(usage.used)} / ${formatTokens(usage.size)}). Click for details or /compact.`
      : `${formatTokens(usage.used)} / ${formatTokens(usage.size)} (${pctRounded}%)`;

  const cacheHitPct =
    detail && detail.inputTokens + detail.cacheReadTokens > 0
      ? Math.round((detail.cacheReadTokens / (detail.inputTokens + detail.cacheReadTokens)) * 100)
      : null;

  return (
    <div
      ref={rootRef}
      className={styles.acpUsageBar}
      role="meter"
      aria-valuenow={pctRounded}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={t('usageBar.ariaLabel', { used: formatTokens(usage.used), total: formatTokens(usage.size) })}
      title={titleHint}
    >
      <button
        type="button"
        className={styles.acpUsageBarTrigger}
        onClick={() => setPopoverOpen((v) => !v)}
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
      >
        <svg
          className={styles.acpUsageBarRing}
          width={SVG_SIZE}
          height={SVG_SIZE}
          viewBox={`0 0 ${SVG_SIZE} ${SVG_SIZE}`}
          aria-hidden="true"
        >
          <circle
            className={styles.acpUsageBarRingTrack}
            cx={SVG_SIZE / 2}
            cy={SVG_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            strokeWidth="1.5"
          />
          <circle
            className={`${styles.acpUsageBarRingFill} ${colorClass}`}
            cx={SVG_SIZE / 2}
            cy={SVG_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={offset}
            transform={`rotate(-90 ${SVG_SIZE / 2} ${SVG_SIZE / 2})`}
          />
        </svg>
        <span className={styles.acpUsageBarPct}>{pctRounded}%</span>
      </button>

      {!popoverOpen && (
        <div className={styles.acpUsageBarTooltip}>
          <span className={styles.acpUsageBarText}>
            {formatTokens(usage.used)}<span className={styles.acpUsageBarTextSep}>/</span>{formatTokens(usage.size)} · {pctRounded}%
          </span>
          {usage.cost && (
            <span className={styles.acpUsageBarCost}>
              {usage.cost.currency}{usage.cost.amount.toFixed(2)}
            </span>
          )}
        </div>
      )}

      {popoverOpen && (
        <div className={styles.acpUsageBarPopover} role="dialog" aria-label={isZh ? '上下文用量详情' : 'Context usage details'}>
          <div className={styles.acpUsageBarPopoverHead}>
            <span>{isZh ? '上下文窗口' : 'Context Window'}</span>
            <strong>{pctRounded}%</strong>
          </div>
          <div className={styles.acpUsageBarMeterTrack}>
            <div
              className={`${styles.acpUsageBarMeterFill} ${
                pct > 80 ? styles.acpUsageBarMeterFillHigh : pct > 50 ? styles.acpUsageBarMeterFillMedium : styles.acpUsageBarMeterFillLow
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className={styles.acpUsageBarPopoverRows}>
            <div className={styles.acpUsageBarPopoverRow}>
              <span>{isZh ? '已用 / 总量' : 'Used / Limit'}</span>
              <code>{formatTokens(usage.used)} / {formatTokens(usage.size)}</code>
            </div>
            {detail?.model && (
              <div className={styles.acpUsageBarPopoverRow}>
                <span>{isZh ? '模型' : 'Model'}</span>
                <code>{detail.model}</code>
              </div>
            )}
            {detail && detail.inputTokens > 0 && (
              <div className={styles.acpUsageBarPopoverRow}>
                <span>{isZh ? '输入 Tokens' : 'Input Tokens'}</span>
                <code>{formatTokens(detail.inputTokens)}</code>
              </div>
            )}
            {detail && detail.cacheReadTokens > 0 && (
              <div className={styles.acpUsageBarPopoverRow}>
                <span>{isZh ? '缓存命中' : 'Cache Read'}</span>
                <code>
                  {formatTokens(detail.cacheReadTokens)}
                  {cacheHitPct !== null ? ` (${cacheHitPct}%)` : ''}
                </code>
              </div>
            )}
            {detail && detail.outputTokens > 0 && (
              <div className={styles.acpUsageBarPopoverRow}>
                <span>{isZh ? '输出 Tokens' : 'Output Tokens'}</span>
                <code>{formatTokens(detail.outputTokens)}</code>
              </div>
            )}
            {usage.cost && (
              <div className={styles.acpUsageBarPopoverRow}>
                <span>{isZh ? '估算费用' : 'Cost'}</span>
                <code>{usage.cost.currency}{usage.cost.amount.toFixed(4)}</code>
              </div>
            )}
          </div>
          {!readOnly && (
            <button
              type="button"
              className={styles.acpUsageBarCompactBtn}
              onClick={() => {
                workbenchUiStore.getState().insertToComposer(sessionId, '/compact ', 'append');
                setPopoverOpen(false);
                showToast({
                  kind: 'info',
                  message: isZh ? '已在输入框填入 /compact，按 Enter 执行压缩' : 'Inserted /compact — press Enter to compact context',
                });
              }}
            >
              <CompressOutlined />
              <span>{isZh ? '插入 /compact 压缩上下文' : 'Insert /compact'}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
