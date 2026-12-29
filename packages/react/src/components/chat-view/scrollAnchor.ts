export interface ScrollAnchorSnapshot {
  /** Global `data-acp-round-index` of the topmost visible round in the viewport. */
  roundIndex: number | null;
  /** `anchorRect.top - scrollerRect.top` at capture time. */
  offsetFromScrollerTop: number;
  /** Fallback scroller metrics if the anchor round is not currently mounted. */
  scrollHeight: number;
  scrollTop: number;
}

export interface ViewportBottomAnchor {
  /** Global `data-acp-round-index` of the anchored round (negative for Quick Chat history, -1 if unavailable). */
  roundIndex: number;
  /** Optional Quick Chat historical segment sessionId when anchored in an earlier cleared segment. */
  quickChatSegmentId?: string;
  /**
   * 0-based DOM-order index among content blocks within the round
   * (`ANCHOR_BLOCK_SELECTOR`), or `-1` for the round container itself.
   */
  blockIndex: number;
  /**
   * UTF-16 character offset within the anchored block's non-ignored text nodes
   * for the last visible character inside the viewport bottom edge, or `null`
   * for non-text blocks (images, diagrams, collapsed cards).
   */
  charOffset: number | null;
  /**
   * Exact vertical offset `anchorRect.bottom - scrollerRect.bottom` at capture time
   * so returning or resizing keeps the bottom-right anchor pinned to the bottom edge.
   */
  offsetFromViewportBottom: number;
  /**
   * Proportion `[0, 1]` of the anchored element's height sitting above the viewport
   * bottom (fallback when a tall non-text block resizes).
   */
  withinBlockRatio: number;
  /** Fallback raw `scrollTop` when DOM layout rects are unavailable (e.g. jsdom). */
  fallbackScrollTop?: number;
}

export type SessionScrollState =
  | { mode: 'bottom' }
  | { mode: 'scrolled'; anchor: ViewportBottomAnchor };

const MAX_SCROLL_STATES = 64;
const sessionScrollStates = new Map<string, SessionScrollState>();

export function getSessionScrollState(
  key: string | null | undefined,
): SessionScrollState | undefined {
  if (!key) return undefined;
  const existing = sessionScrollStates.get(key);
  if (!existing) return undefined;
  sessionScrollStates.delete(key);
  sessionScrollStates.set(key, existing);
  return existing;
}

export function setSessionScrollState(
  key: string | null | undefined,
  state: SessionScrollState,
): void {
  if (!key) return;
  sessionScrollStates.delete(key);
  sessionScrollStates.set(key, state);
  while (sessionScrollStates.size > MAX_SCROLL_STATES) {
    const oldest = sessionScrollStates.keys().next().value;
    if (oldest === undefined) break;
    sessionScrollStates.delete(oldest);
  }
}

export function clearSessionScrollStates(panePrefix?: string): void {
  if (!panePrefix) {
    sessionScrollStates.clear();
    return;
  }
  const prefix = `${panePrefix}:`;
  for (const key of Array.from(sessionScrollStates.keys())) {
    if (key.startsWith(prefix)) {
      sessionScrollStates.delete(key);
    }
  }
}

const ANCHOR_BLOCK_SELECTOR =
  'p, li, pre, blockquote, tr, h1, h2, h3, h4, h5, h6, details, figure, img';

function isIgnoredForAnchor(node: Node, root: HTMLElement): boolean {
  let el: HTMLElement | null =
    node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  while (el && el !== root) {
    const tag = el.tagName;
    if (
      tag === 'BUTTON' ||
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      el.getAttribute('aria-hidden') === 'true'
    ) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

function getAnchorBlocks(roundEl: HTMLElement): HTMLElement[] {
  const raw = roundEl.querySelectorAll<HTMLElement>(ANCHOR_BLOCK_SELECTOR);
  const out: HTMLElement[] = [];
  for (let i = 0; i < raw.length; i++) {
    const el = raw[i];
    if (!isIgnoredForAnchor(el, roundEl)) {
      out.push(el);
    }
  }
  return out;
}

interface TextNodeSlice {
  node: Text;
  start: number;
  length: number;
}

function collectMeasurableTextNodes(root: HTMLElement): TextNodeSlice[] {
  if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
    return [];
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const out: TextNodeSlice[] = [];
  let offset = 0;
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    if (!isIgnoredForAnchor(node, root)) {
      const len = node.nodeValue?.length ?? 0;
      if (len > 0) {
        out.push({ node, start: offset, length: len });
        offset += len;
      }
    }
    current = walker.nextNode();
  }
  return out;
}

function measureCharRect(node: Text, index: number): DOMRect | null {
  const value = node.nodeValue;
  if (!value || value.length === 0) return null;
  let start = Math.max(0, Math.min(value.length - 1, index));
  let end = start + 1;
  const code = value.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
    const prev = value.charCodeAt(start - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      start -= 1;
    }
  } else if (code >= 0xd800 && code <= 0xdbff && end < value.length) {
    const next = value.charCodeAt(end);
    if (next >= 0xdc00 && next <= 0xdfff) {
      end += 1;
    }
  }
  try {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    const rect = range.getBoundingClientRect();
    return rect && (rect.width > 0 || rect.height > 0) ? rect : null;
  } catch {
    return null;
  }
}

function measureTextNodeRect(node: Text): DOMRect | null {
  try {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rect = range.getBoundingClientRect();
    return rect && (rect.width > 0 || rect.height > 0) ? rect : null;
  } catch {
    return null;
  }
}

function findLastVisibleCharInElement(
  root: HTMLElement,
  viewportTop: number,
  viewportBottom: number,
): { charOffset: number; rect: DOMRect } | null {
  const slices = collectMeasurableTextNodes(root);
  if (slices.length === 0) return null;

  for (let i = slices.length - 1; i >= 0; i--) {
    const slice = slices[i];
    const value = slice.node.nodeValue;
    if (!value) continue;
    const nodeRect = measureTextNodeRect(slice.node);
    if (!nodeRect) continue;
    if (nodeRect.top >= viewportBottom - 1) continue;
    if (nodeRect.bottom < viewportTop) break;

    if (nodeRect.bottom <= viewportBottom + 2) {
      for (let idx = value.length - 1; idx >= 0; idx--) {
        if (/\s/.test(value[idx])) continue;
        const rect = measureCharRect(slice.node, idx);
        if (rect && rect.bottom <= viewportBottom + 2) {
          return { charOffset: slice.start + idx, rect };
        }
      }
      continue;
    }

    // Node straddles the viewport bottom: binary search for the last visible char.
    let lo = 0;
    let hi = value.length - 1;
    let bestIdx = -1;
    let bestRect: DOMRect | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = measureCharRect(slice.node, mid);
      if (!rect) {
        hi = mid - 1;
        continue;
      }
      if (rect.bottom <= viewportBottom + 2) {
        bestIdx = mid;
        bestRect = rect;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    // If every char's bottom extends slightly below the viewport edge, fall back to
    // the last char whose top is still inside the viewport.
    if (bestIdx < 0) {
      lo = 0;
      hi = value.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const rect = measureCharRect(slice.node, mid);
        if (!rect) {
          hi = mid - 1;
          continue;
        }
        if (rect.top < viewportBottom - 1) {
          bestIdx = mid;
          bestRect = rect;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
    }

    if (bestIdx >= 0 && bestRect) {
      // Prefer anchoring on a visible non-whitespace glyph when trailing space sits at the cut.
      let snappedIdx = bestIdx;
      let snappedRect = bestRect;
      for (let back = 0; back < 8 && snappedIdx > 0 && /\s/.test(value[snappedIdx]); back++) {
        snappedIdx -= 1;
        const r = measureCharRect(slice.node, snappedIdx);
        if (r) snappedRect = r;
      }
      return { charOffset: slice.start + snappedIdx, rect: snappedRect };
    }
  }

  return null;
}

function resolveCharRectByOffset(root: HTMLElement, charOffset: number): DOMRect | null {
  if (charOffset < 0) return null;
  const slices = collectMeasurableTextNodes(root);
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i];
    if (charOffset < slice.start + slice.length) {
      return measureCharRect(slice.node, charOffset - slice.start);
    }
  }
  return null;
}

/**
 * Capture a bottom-edge viewport anchor identifying the deepest visible block
 * (and, for text blocks, the exact bottom-right visible character offset) inside
 * `scroller`. Used to preserve reading position across session/subagent switches
 * and viewport resizes.
 */
export function captureViewportBottomAnchor(
  scroller: HTMLElement | null,
): ViewportBottomAnchor | null {
  if (!scroller) return null;
  const scrollerRect = scroller.getBoundingClientRect();
  const hasViewportGeom = scrollerRect.height > 0 || scrollerRect.width > 0;
  const nodes = scroller.querySelectorAll<HTMLElement>('[data-acp-round-index]');

  if (hasViewportGeom) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const roundEl = nodes[i];
      const roundRect = roundEl.getBoundingClientRect();
      if (roundRect.height <= 0 && roundRect.width <= 0) continue;
      if (roundRect.top >= scrollerRect.bottom - 2 || roundRect.bottom <= scrollerRect.top + 2) {
        continue;
      }
      const roundIndex = Number(roundEl.getAttribute('data-acp-round-index'));
      if (!Number.isInteger(roundIndex)) continue;
      const quickChatSegmentId = roundEl.getAttribute('data-acp-qc-segment') || undefined;

      const blocks = getAnchorBlocks(roundEl);
      let chosenBlock: HTMLElement | null = null;
      let chosenBlockIndex = -1;
      for (let b = blocks.length - 1; b >= 0; b--) {
        const blockEl = blocks[b];
        const bRect = blockEl.getBoundingClientRect();
        if (bRect.height <= 0 && bRect.width <= 0) continue;
        if (bRect.top < scrollerRect.bottom - 2 && bRect.bottom > scrollerRect.top + 2) {
          chosenBlock = blockEl;
          chosenBlockIndex = b;
          break;
        }
      }

      const targetEl = chosenBlock ?? roundEl;
      const targetRect = targetEl.getBoundingClientRect();
      const withinBlockRatio = Math.max(
        0,
        Math.min(1, (scrollerRect.bottom - targetRect.top) / Math.max(1, targetRect.height)),
      );

      const charHit = findLastVisibleCharInElement(
        targetEl,
        scrollerRect.top,
        scrollerRect.bottom,
      );
      if (charHit) {
        const offsetFromViewportBottom = Math.min(
          2,
          Math.max(-Math.max(48, scrollerRect.height), charHit.rect.bottom - scrollerRect.bottom),
        );
        return {
          roundIndex,
          ...(quickChatSegmentId ? { quickChatSegmentId } : {}),
          blockIndex: chosenBlockIndex,
          charOffset: charHit.charOffset,
          offsetFromViewportBottom,
          withinBlockRatio,
          fallbackScrollTop: scroller.scrollTop,
        };
      }

      return {
        roundIndex,
        ...(quickChatSegmentId ? { quickChatSegmentId } : {}),
        blockIndex: chosenBlockIndex,
        charOffset: null,
        offsetFromViewportBottom: targetRect.bottom - scrollerRect.bottom,
        withinBlockRatio,
        fallbackScrollTop: scroller.scrollTop,
      };
    }
  }

  // Zero-rect fallback (e.g. jsdom unit tests): record last mounted round + scrollTop.
  let fallbackRoundIndex = -1;
  let fallbackQcSeg: string | undefined;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const parsed = Number(nodes[i].getAttribute('data-acp-round-index'));
    if (Number.isInteger(parsed)) {
      fallbackRoundIndex = parsed;
      fallbackQcSeg = nodes[i].getAttribute('data-acp-qc-segment') || undefined;
      break;
    }
  }
  return {
    roundIndex: fallbackRoundIndex,
    ...(fallbackQcSeg ? { quickChatSegmentId: fallbackQcSeg } : {}),
    blockIndex: -1,
    charOffset: null,
    offsetFromViewportBottom: 0,
    withinBlockRatio: 1,
    fallbackScrollTop: scroller.scrollTop,
  };
}

/**
 * Scroll `scroller` so a previously captured `ViewportBottomAnchor` stays pinned
 * to the viewport bottom edge across session switches and container resizes.
 */
export function alignViewportBottomAnchor(
  scroller: HTMLElement | null,
  anchor: ViewportBottomAnchor,
): RoundAlignResult {
  if (!scroller) return 'not_mounted';

  if (anchor.roundIndex === -1) {
    if (anchor.fallbackScrollTop !== undefined) {
      scroller.scrollTop = Math.max(0, anchor.fallbackScrollTop);
      return 'aligned';
    }
    return 'not_mounted';
  }

  const roundEl = scroller.querySelector<HTMLElement>(
    `[data-acp-round-index="${anchor.roundIndex}"]`,
  );
  if (!roundEl) return 'not_mounted';

  const targetEl =
    anchor.blockIndex >= 0
      ? (getAnchorBlocks(roundEl)[anchor.blockIndex] ?? roundEl)
      : roundEl;
  const scrollerRect = scroller.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();

  if (
    (scrollerRect.height <= 0 && scrollerRect.width <= 0) ||
    (targetRect.height <= 0 && targetRect.width <= 0)
  ) {
    if (anchor.fallbackScrollTop !== undefined) {
      scroller.scrollTop = Math.max(0, anchor.fallbackScrollTop);
      return 'aligned';
    }
    return 'not_mounted';
  }

  let delta: number | null = null;
  if (anchor.charOffset !== null) {
    const charRect = resolveCharRectByOffset(targetEl, anchor.charOffset);
    if (charRect) {
      const desiredBottom = Math.max(
        scrollerRect.top + charRect.height,
        Math.min(scrollerRect.bottom + 2, scrollerRect.bottom + anchor.offsetFromViewportBottom),
      );
      delta = charRect.bottom - desiredBottom;
    }
  }

  if (delta === null) {
    if (anchor.withinBlockRatio < 0.98 && targetRect.height > 2) {
      const currentPointY = targetRect.top + targetRect.height * anchor.withinBlockRatio;
      delta = currentPointY - scrollerRect.bottom;
    } else {
      const desiredBottom = scrollerRect.bottom + Math.min(2, anchor.offsetFromViewportBottom);
      delta = targetRect.bottom - desiredBottom;
    }
  }

  if (Math.abs(delta) <= 1) return 'aligned';
  const before = scroller.scrollTop;
  scroller.scrollTop = Math.max(0, before + delta);
  return Math.abs(scroller.scrollTop - before) > 0.5 ? 'adjusted' : 'aligned';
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
