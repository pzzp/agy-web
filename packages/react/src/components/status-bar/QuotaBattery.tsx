import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ReloadOutlined } from '@ant-design/icons';
import { sessionStore } from '@acp-components/core';
import { PlatformContext } from '../../context/PlatformContext';
import type { HostQuotaBucket, HostQuotaData, HostQuotaGroup } from '../../context/PlatformContext';
import { useAcpStore } from '../../hooks/useAcpStore';
import { useI18n } from '../../i18n';
import styles from './quota-battery.module.scss';

const POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes when tab is visible
const TURN_DEBOUNCE_MS = 1_500; // Wait briefly after turn completes so backend quota settles
const TURN_MIN_INTERVAL_MS = 30_000; // Throttle turn-triggered refreshes to at most once / 30s
const STALE_ON_VISIBLE_MS = 3 * 60 * 1000; // Refresh on tab focus if older than 3 minutes
const MAX_RESET_TIMER_MS = 6 * 60 * 60 * 1000; // Only arm exact reset timers within 6 hours

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseIsoDate(iso?: string): Date | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** Compact rough countdown for the inline footer batteries (e.g. "3h", "45m", "6d"). */
export function formatRoughCountdown(resetTime: string | undefined, now = new Date()): string {
  const dt = parseIsoDate(resetTime);
  if (!dt) return '';
  const diffMs = dt.getTime() - now.getTime();
  if (diffMs <= 0) return '0m';
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(diffMs / 3_600_000);
  if (totalHours < 24) return `${totalHours}h`;
  const days = Math.floor(diffMs / 86_400_000);
  return `${days}d`;
}

/** Detailed reset time + relative countdown for the hover popover. */
export function formatDetailedResetTime(
  resetTime: string | undefined,
  remainingFraction: number,
  isZh: boolean,
  now = new Date(),
): string {
  const dt = parseIsoDate(resetTime);
  if (!dt) {
    if (remainingFraction >= 0.999) {
      return isZh ? '满额（当前窗口尚未消耗）' : 'Full (unused in current window)';
    }
    return isZh ? '刷新时间未知' : 'Reset time unavailable';
  }
  const hhmm = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
  const mmdd = `${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const dateLabel = isSameLocalDay(dt, now)
    ? isZh ? `今天 ${hhmm}` : `Today ${hhmm}`
    : `${mmdd} ${hhmm}`;

  const diffMs = dt.getTime() - now.getTime();
  if (diffMs <= 0) {
    return isZh ? `${dateLabel}（即将刷新）` : `${dateLabel} (refreshing soon)`;
  }

  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const mins = totalMinutes % 60;

  let rel: string;
  if (days > 0) {
    rel = isZh
      ? hours > 0 ? `${days}天${hours}小时后` : `${days}天后`
      : hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
  } else if (hours > 0) {
    rel = isZh
      ? mins > 0 ? `${hours}小时${mins}分后` : `${hours}小时后`
      : mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  } else {
    rel = isZh ? `${mins}分钟后` : `in ${mins}m`;
  }

  return isZh ? `${dateLabel} 刷新 · ${rel}` : `Resets ${dateLabel} · ${rel}`;
}

function formatUpdatedAgo(fetchedAt: string | undefined, isZh: boolean, nowMs: number): string {
  if (!fetchedAt) return '';
  const ts = Date.parse(fetchedAt);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 30) return isZh ? '刚刚更新' : 'Updated just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前更新` : `Updated ${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return isZh ? `${diffHr} 小时前更新` : `Updated ${diffHr}h ago`;
}

export function selectActiveQuotaGroup(
  groups: HostQuotaGroup[],
  activeModelId?: string | null,
): HostQuotaGroup | undefined {
  if (groups.length === 0) return undefined;
  const model = (activeModelId ?? '').toLowerCase();
  if (model) {
    const isThirdParty =
      model.includes('claude') ||
      model.includes('opus') ||
      model.includes('sonnet') ||
      model.includes('haiku') ||
      model.includes('gpt') ||
      model.includes('o1') ||
      model.includes('o3');
    if (isThirdParty) {
      const matched = groups.find((g) => /claude|gpt|3p/i.test(g.name));
      if (matched) return matched;
    } else if (model.includes('gemini') || model.includes('orchestrator')) {
      const matched = groups.find((g) => /gemini/i.test(g.name));
      if (matched) return matched;
    }
  }
  return groups.find((g) => /gemini/i.test(g.name)) ?? groups[0];
}

function findBucket(group: HostQuotaGroup | undefined, targetWindow: '5h' | 'weekly'): HostQuotaBucket | undefined {
  if (!group) return undefined;
  return group.buckets.find((b) => {
    const win = b.window.toLowerCase();
    const name = b.name.toLowerCase();
    if (targetWindow === '5h') {
      return win === '5h' || win.includes('5') || name.includes('five hour') || name.includes('5-hour');
    }
    return win === 'weekly' || win.includes('week') || name.includes('week');
  });
}

function getBatteryLevelClass(pct: number): string {
  if (pct < 15) return styles.acpQuotaBatteryLow;
  if (pct < 40) return styles.acpQuotaBatteryMid;
  return styles.acpQuotaBatteryHigh;
}

function BatteryGlyph({
  fraction,
  size = 'xs',
}: {
  fraction: number;
  size?: 'xs' | 'md';
}) {
  const clamped = Math.max(0, Math.min(1, fraction));
  const pct = Math.round(clamped * 100);
  const fillWidth = Math.max(clamped > 0 ? 1.5 : 0, clamped * 14);
  const levelClass = getBatteryLevelClass(pct);
  const w = size === 'md' ? 22 : 14;
  const h = size === 'md' ? 11 : 8;

  return (
    <svg
      className={`${styles.acpQuotaBatterySvg} ${levelClass}`}
      width={w}
      height={h}
      viewBox="0 0 22 11"
      aria-hidden="true"
    >
      <rect
        x="0.75"
        y="0.75"
        width="17.5"
        height="9.5"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        className={styles.acpQuotaBatteryShell}
      />
      <rect
        x="19.2"
        y="3.1"
        width="2"
        height="4.8"
        rx="0.9"
        fill="currentColor"
        className={styles.acpQuotaBatteryCap}
      />
      {fillWidth > 0 && (
        <rect
          x="2.5"
          y="2.5"
          width={fillWidth}
          height="6"
          rx="1"
          className={styles.acpQuotaBatteryFill}
        />
      )}
    </svg>
  );
}

export interface QuotaBatteryProps {
  collapsed?: boolean;
}

export function QuotaBattery({ collapsed = false }: QuotaBatteryProps) {
  const platform = useContext(PlatformContext);
  const loadQuota = platform?.hostSettings?.loadQuota;
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;

  const activeSessionId = useAcpStore((s) => s.activeSessionId);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);

  const [quota, setQuota] = useState<HostQuotaData | null>(null);
  const [loading, setLoading] = useState(false);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ left: number; bottom: number } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const triggerRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFetchAtRef = useRef(0);
  const dirtyWhileHiddenRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    };
  }, []);

  // Track active session's model option so the compact bar highlights the matching quota group.
  useEffect(() => {
    const readModel = () => {
      if (!activeSessionId) {
        setActiveModelId(null);
        return;
      }
      const opts = sessionStore.getState().sessions.get(activeSessionId)?.configOptions ?? [];
      const modelOpt = opts.find((o) => o.type === 'select' && (o.category === 'model' || o.id === 'model'));
      setActiveModelId(modelOpt && modelOpt.type === 'select' ? modelOpt.currentValue : null);
    };
    readModel();
    return sessionStore.subscribe(readModel);
  }, [activeSessionId]);

  const fetchQuota = useCallback(
    async (opts?: { force?: boolean }) => {
      if (!loadQuota) return;
      if (mountedRef.current) setLoading(true);
      try {
        const res = await loadQuota(opts);
        if (!mountedRef.current) return;
        if (res && Array.isArray(res.groups) && res.groups.length > 0) {
          setQuota(res);
          lastFetchAtRef.current = Date.now();
          dirtyWhileHiddenRef.current = false;
        }
      } catch {
        // Silently ignore transient quota fetch errors so the indicator stays unobtrusive
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [loadQuota],
  );

  // 1. Initial load + 5-minute periodic refresh while visible + tab visibility catch-up.
  useEffect(() => {
    if (!loadQuota) return;
    void fetchQuota();

    const intervalId = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void fetchQuota();
      }
    }, POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const age = Date.now() - lastFetchAtRef.current;
      if (dirtyWhileHiddenRef.current || age >= STALE_ON_VISIBLE_MS) {
        void fetchQuota();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loadQuota, fetchQuota]);

  // 2. CLI-style refresh after an agent turn finishes (streaming: true -> false),
  // debounced 1.5s and throttled to at most once every 30s.
  useEffect(() => {
    if (!loadQuota) return;
    const prevStreaming = new Map<string, boolean>();
    for (const [sid, data] of sessionStore.getState().sessions) {
      prevStreaming.set(sid, data.isStreaming);
    }

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const unsub = sessionStore.subscribe((state) => {
      let anyFinished = false;
      for (const [sid, data] of state.sessions) {
        const was = prevStreaming.get(sid) ?? false;
        if (was && !data.isStreaming && !data.isLoadingHistory) {
          anyFinished = true;
        }
        prevStreaming.set(sid, data.isStreaming);
      }
      for (const sid of Array.from(prevStreaming.keys())) {
        if (!state.sessions.has(sid)) prevStreaming.delete(sid);
      }

      if (!anyFinished) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        dirtyWhileHiddenRef.current = true;
        return;
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (Date.now() - lastFetchAtRef.current >= TURN_MIN_INTERVAL_MS) {
          void fetchQuota({ force: true });
        }
      }, TURN_DEBOUNCE_MS);
    });

    return () => {
      unsub();
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, [loadQuota, fetchQuota]);

  // 3. One-shot timer right after the soonest quota reset boundary passes.
  useEffect(() => {
    if (!loadQuota || !quota) return;
    const now = Date.now();
    let soonestMs = Infinity;
    for (const group of quota.groups) {
      for (const bucket of group.buckets) {
        const ts = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
        if (Number.isFinite(ts) && ts > now && ts - now <= MAX_RESET_TIMER_MS) {
          if (ts < soonestMs) soonestMs = ts;
        }
      }
    }
    if (!Number.isFinite(soonestMs)) return;
    const delay = Math.max(3_000, soonestMs - now + 3_000);
    const timer = window.setTimeout(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void fetchQuota({ force: true });
      } else {
        dirtyWhileHiddenRef.current = true;
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [loadQuota, quota, fetchQuota]);

  // Keep rough countdown fresh even when popover is closed (updates every 60s).
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), popoverOpen ? 30_000 : 60_000);
    return () => window.clearInterval(id);
  }, [popoverOpen]);

  const activeGroup = useMemo(
    () => selectActiveQuotaGroup(quota?.groups ?? [], activeModelId),
    [quota?.groups, activeModelId],
  );
  const fiveHourBucket = useMemo(() => findBucket(activeGroup, '5h'), [activeGroup]);
  const weeklyBucket = useMemo(() => findBucket(activeGroup, 'weekly'), [activeGroup]);

  const updatePopoverPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const popWidth = 286;
    const margin = 8;
    const left = collapsed
      ? Math.min(window.innerWidth - popWidth - margin, rect.right + 8)
      : Math.max(margin, Math.min(window.innerWidth - popWidth - margin, rect.left));
    const bottom = Math.max(margin, window.innerHeight - rect.top + 6);
    setPopoverPos({ left, bottom });
  }, [collapsed]);

  const openPopover = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    updatePopoverPosition();
    setPopoverOpen(true);
  }, [updatePopoverPosition]);

  const scheduleClosePopover = useCallback(() => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setPopoverOpen(false);
    }, 140);
  }, []);

  if (!loadQuota || !quota || !activeGroup || (!fiveHourBucket && !weeklyBucket)) {
    return null;
  }

  const nowDate = new Date(nowTick);
  const fiveHourPct = fiveHourBucket ? Math.round(fiveHourBucket.remainingFraction * 100) : null;
  const weeklyPct = weeklyBucket ? Math.round(weeklyBucket.remainingFraction * 100) : null;
  const fiveHourRough = fiveHourBucket ? formatRoughCountdown(fiveHourBucket.resetTime, nowDate) : '';
  const weeklyRough = weeklyBucket ? formatRoughCountdown(weeklyBucket.resetTime, nowDate) : '';

  const popover =
    popoverOpen && popoverPos
      ? createPortal(
          <div
            className={styles.acpQuotaPopover}
            role="tooltip"
            style={{ left: popoverPos.left, bottom: popoverPos.bottom }}
            onMouseEnter={openPopover}
            onMouseLeave={scheduleClosePopover}
          >
            <div className={styles.acpQuotaPopoverHeader}>
              <span className={styles.acpQuotaPopoverTitle}>
                {isZh ? 'Antigravity 额度' : 'Antigravity Quota'}
              </span>
              <button
                type="button"
                className={styles.acpQuotaRefreshBtn}
                disabled={loading}
                onClick={(e) => {
                  e.stopPropagation();
                  void fetchQuota({ force: true });
                }}
                aria-label={isZh ? '立即刷新额度' : 'Refresh quota now'}
                title={isZh ? '立即刷新额度' : 'Refresh quota now'}
              >
                <ReloadOutlined spin={loading} />
              </button>
            </div>

            <div className={styles.acpQuotaGroups}>
              {quota.groups.map((group) => {
                const isActive = group.name === activeGroup.name;
                const g5h = findBucket(group, '5h');
                const gWk = findBucket(group, 'weekly');
                const orderedBuckets: Array<{ label: string; bucket: HostQuotaBucket }> = [];
                if (g5h) orderedBuckets.push({ label: isZh ? '5小时额度' : '5-Hour Limit', bucket: g5h });
                if (gWk) orderedBuckets.push({ label: isZh ? '周额度' : 'Weekly Limit', bucket: gWk });
                if (orderedBuckets.length === 0) {
                  for (const b of group.buckets) {
                    orderedBuckets.push({ label: b.name, bucket: b });
                  }
                }
                return (
                  <div
                    key={group.name}
                    className={`${styles.acpQuotaGroup}${isActive ? ` ${styles.acpQuotaGroupActive}` : ''}`}
                  >
                    <div className={styles.acpQuotaGroupHead}>
                      <span className={styles.acpQuotaGroupName}>{group.name}</span>
                      {isActive && quota.groups.length > 1 && (
                        <span className={styles.acpQuotaGroupTag}>
                          {isZh ? '当前' : 'Active'}
                        </span>
                      )}
                    </div>
                    {group.description && (
                      <div className={styles.acpQuotaGroupDesc}>{group.description}</div>
                    )}
                    <div className={styles.acpQuotaGroupBuckets}>
                      {orderedBuckets.map(({ label, bucket }) => {
                        const pct = Math.round(bucket.remainingFraction * 100);
                        return (
                          <div key={bucket.id} className={styles.acpQuotaDetailRow}>
                            <div className={styles.acpQuotaDetailTop}>
                              <span className={styles.acpQuotaDetailLabel}>{label}</span>
                              <span className={styles.acpQuotaDetailValue}>
                                <BatteryGlyph fraction={bucket.remainingFraction} size="md" />
                                <span className={styles.acpQuotaDetailPct}>{pct}%</span>
                              </span>
                            </div>
                            <div className={styles.acpQuotaDetailReset}>
                              {formatDetailedResetTime(bucket.resetTime, bucket.remainingFraction, isZh, nowDate)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className={styles.acpQuotaPopoverFooter}>
              <span>{formatUpdatedAgo(quota.fetchedAt, isZh, nowTick)}</span>
              <span>{isZh ? '回合结束后自动刷新' : 'Auto-refreshes after turns'}</span>
            </div>
          </div>,
          document.body,
        )
      : null;

  if (collapsed) {
    return (
      <>
        <div
          ref={triggerRef}
          className={`${styles.acpQuotaStrip} ${styles.acpQuotaStripCollapsed}`}
          tabIndex={0}
          role="button"
          aria-label={
            isZh
              ? `AGY 额度：5h 剩余 ${fiveHourPct ?? '-'}%，1w 剩余 ${weeklyPct ?? '-'}%`
              : `AGY Quota: 5h ${fiveHourPct ?? '-'}%, 1w ${weeklyPct ?? '-'}%`
          }
          onMouseEnter={openPopover}
          onMouseLeave={scheduleClosePopover}
          onFocus={openPopover}
          onBlur={scheduleClosePopover}
          onClick={() => void fetchQuota({ force: true })}
        >
          {fiveHourBucket && <BatteryGlyph fraction={fiveHourBucket.remainingFraction} size="xs" />}
          {weeklyBucket && <BatteryGlyph fraction={weeklyBucket.remainingFraction} size="xs" />}
        </div>
        {popover}
      </>
    );
  }

  return (
    <>
      <div
        ref={triggerRef}
        className={styles.acpQuotaStrip}
        tabIndex={0}
        role="button"
        aria-label={
          isZh
            ? `AGY 额度（${activeGroup.name}）：5h 剩余 ${fiveHourPct ?? '-'}%，1w 剩余 ${weeklyPct ?? '-'}%`
            : `AGY Quota (${activeGroup.name}): 5h ${fiveHourPct ?? '-'}%, 1w ${weeklyPct ?? '-'}%`
        }
        onMouseEnter={openPopover}
        onMouseLeave={scheduleClosePopover}
        onFocus={openPopover}
        onBlur={scheduleClosePopover}
        onClick={() => void fetchQuota({ force: true })}
      >
        {fiveHourBucket && (
          <span className={styles.acpQuotaItem}>
            <span className={styles.acpQuotaWindow}>5h</span>
            <BatteryGlyph fraction={fiveHourBucket.remainingFraction} size="xs" />
            {fiveHourRough && <span className={styles.acpQuotaEta}>{fiveHourRough}</span>}
          </span>
        )}
        {weeklyBucket && (
          <span className={styles.acpQuotaItem}>
            <span className={styles.acpQuotaWindow}>1w</span>
            <BatteryGlyph fraction={weeklyBucket.remainingFraction} size="xs" />
            {weeklyRough && <span className={styles.acpQuotaEta}>{weeklyRough}</span>}
          </span>
        )}
      </div>
      {popover}
    </>
  );
}
