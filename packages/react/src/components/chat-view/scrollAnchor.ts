export interface ScrollAnchorSnapshot {
  /** Global `data-acp-round-index` of the topmost visible round in the viewport. */
  roundIndex: number | null;
  /** `anchorRect.top - scrollerRect.top` at capture time. */
  offsetFromScrollerTop: number;
  /** Fallback scroller metrics if the anchor round is not currently mounted. */
  scrollHeight: number;
  scrollTop: number;
}

/**
 * Capture the exact visual position of the topmost visible round inside
 * `scroller` right before prepending earlier rounds so we can hold the user's
 * reading position pixel-steady across variable-height prepends.
 */
export function captureScrollAnchor(scroller: HTMLElement | null): ScrollAnchorSnapshot | null {
  if (!scroller) return null;
  const scrollerRect = scroller.getBoundingClientRect();
  const nodes = scroller.querySelectorAll<HTMLElement>('[data-acp-round-index]');

  let bestRoundIndex: number | null = null;
  let bestOffset = 0;

  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) continue;
    // First round whose bottom edge is inside/below the top of the viewport.
    if (rect.bottom > scrollerRect.top + 4) {
      const parsed = Number(el.getAttribute('data-acp-round-index'));
      if (Number.isInteger(parsed)) {
        bestRoundIndex = parsed;
        bestOffset = rect.top - scrollerRect.top;
        break;
      }
    }
  }

  return {
    roundIndex: bestRoundIndex,
    offsetFromScrollerTop: bestOffset,
    scrollHeight: scroller.scrollHeight,
    scrollTop: scroller.scrollTop,
  };
}

/**
 * Synchronously compensate `scroller.scrollTop` so the previously captured
 * anchor round stays at the exact same viewport Y offset after prepending
 * variable-height items above it.
 */
export function restoreScrollAnchor(
  scroller: HTMLElement | null,
  anchor: ScrollAnchorSnapshot | null,
): boolean {
  if (!scroller || !anchor) return false;

  if (anchor.roundIndex !== null) {
    const el = scroller.querySelector<HTMLElement>(
      `[data-acp-round-index="${anchor.roundIndex}"]`,
    );
    if (el) {
      const scrollerRect = scroller.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 || rect.width > 0) {
        const currentOffset = rect.top - scrollerRect.top;
        const delta = currentOffset - anchor.offsetFromScrollerTop;
        if (Math.abs(delta) > 1) {
          scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
        }
        return true;
      }
    }
  }

  const heightDelta = scroller.scrollHeight - anchor.scrollHeight;
  if (heightDelta > 0) {
    scroller.scrollTop = Math.max(0, anchor.scrollTop + heightDelta);
    return true;
  }
  return false;
}

export type RoundAlignResult = 'aligned' | 'adjusted' | 'not_mounted';

/**
 * Scroll `scroller` so the top of `[data-acp-round-index="<roundIndex>"]`
 * (where `<UserMessage>` renders, with the model output flowing below it)
 * sits cleanly at `topPadding` pixels below the viewport top.
 *
 * Returns `'not_mounted'` if virtualized out of the DOM, `'adjusted'` when
 * `scrollTop` moved, or `'aligned'` when already within 1px (or clamped at
 * scroll bounds).
 */
export function alignRoundToViewportTop(
  scroller: HTMLElement | null,
  roundIndex: number,
  topPadding = 16,
): RoundAlignResult {
  if (!scroller) return 'not_mounted';
  const el = scroller.querySelector<HTMLElement>(
    `[data-acp-round-index="${roundIndex}"]`,
  );
  if (!el) return 'not_mounted';
  const rect = el.getBoundingClientRect();
  if (rect.height <= 0 && rect.width <= 0) return 'not_mounted';

  const scrollerRect = scroller.getBoundingClientRect();
  const delta = rect.top - (scrollerRect.top + topPadding);
  if (Math.abs(delta) <= 1) return 'aligned';

  const before = scroller.scrollTop;
  scroller.scrollTop = Math.max(0, before + delta);
  return Math.abs(scroller.scrollTop - before) > 0.5 ? 'adjusted' : 'aligned';
}

/**
 * Return the global `data-acp-round-index` of the round currently visible at
 * the top of `scroller` (ignoring rounds scrolled past the top edge).
 */
export function findTopVisibleRoundIndex(
  scroller: HTMLElement | null,
  topPadding = 24,
): number | null {
  if (!scroller) return null;
  const scrollerRect = scroller.getBoundingClientRect();
  const nodes = scroller.querySelectorAll<HTMLElement>('[data-acp-round-index]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) continue;
    if (rect.bottom > scrollerRect.top + topPadding) {
      const parsed = Number(el.getAttribute('data-acp-round-index'));
      if (Number.isInteger(parsed)) return parsed;
    }
  }
  return null;
}
