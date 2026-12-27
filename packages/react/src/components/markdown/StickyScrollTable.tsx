import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import styles from './sticky-scroll-table.module.scss';

export interface StickyScrollTableProps {
  children: React.ReactNode;
  className?: string;
  tableClassName?: string;
}

/**
 * Wraps a `<table>` with horizontal overflow scrolling and a bottom sticky
 * scrollbar (`position: sticky; bottom: 0`) that floats at the bottom edge of
 * the visible viewport of the table whenever the table overflows horizontally.
 *
 * The outer root intentionally sets NO `overflow` property so the sticky bar
 * sticks against the enclosing vertical scroll container (ChatView Virtuoso,
 * FileViewer scroll pane, etc.).
 */
export function StickyScrollTable({
  children,
  className,
  tableClassName,
}: StickyScrollTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [metrics, setMetrics] = useState<{ overflows: boolean; contentWidth: number }>({
    overflows: false,
    contentWidth: 0,
  });

  const measure = useCallback(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const clientWidth = scrollEl.clientWidth;
    const scrollWidth = scrollEl.scrollWidth;
    const overflows = clientWidth > 0 && scrollWidth - clientWidth > 1;
    setMetrics((prev) =>
      prev.overflows === overflows && prev.contentWidth === scrollWidth
        ? prev
        : { overflows, contentWidth: scrollWidth },
    );
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [measure, children]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const tableEl = tableRef.current;
    if (!scrollEl) return;

    measure();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => measure());
      ro.observe(scrollEl);
      if (tableEl) ro.observe(tableEl);
      return () => ro.disconnect();
    }

    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [measure]);

  // Keep the floating bar aligned whenever it mounts or its track width changes.
  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    const barEl = barRef.current;
    if (metrics.overflows && scrollEl && barEl && Math.abs(barEl.scrollLeft - scrollEl.scrollLeft) > 1) {
      barEl.scrollLeft = scrollEl.scrollLeft;
    }
  }, [metrics.overflows, metrics.contentWidth]);

  const handleTableScroll = useCallback(() => {
    const scrollEl = scrollRef.current;
    const barEl = barRef.current;
    if (!scrollEl || !barEl) return;
    if (Math.abs(barEl.scrollLeft - scrollEl.scrollLeft) > 1) {
      barEl.scrollLeft = scrollEl.scrollLeft;
    }
  }, []);

  const handleBarScroll = useCallback(() => {
    const scrollEl = scrollRef.current;
    const barEl = barRef.current;
    if (!scrollEl || !barEl) return;
    if (Math.abs(scrollEl.scrollLeft - barEl.scrollLeft) > 1) {
      scrollEl.scrollLeft = barEl.scrollLeft;
    }
  }, []);

  return (
    <div className={`${styles.acpStickyTable}${className ? ` ${className}` : ''}`}>
      <div
        ref={scrollRef}
        className={`${styles.acpStickyTableScroll}${
          metrics.overflows ? ` ${styles.acpStickyTableScrollManaged}` : ''
        }`}
        onScroll={handleTableScroll}
      >
        <table ref={tableRef} className={tableClassName}>
          {children}
        </table>
      </div>
      {metrics.overflows && (
        <div
          ref={barRef}
          className={styles.acpStickyTableBar}
          onScroll={handleBarScroll}
          aria-hidden="true"
          data-testid="sticky-table-scrollbar"
        >
          <div
            className={styles.acpStickyTableBarTrack}
            style={{ width: `${metrics.contentWidth}px` }}
          />
        </div>
      )}
    </div>
  );
}
