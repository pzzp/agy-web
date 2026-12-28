function isIgnoredForEndChar(node: Node, root: HTMLElement): boolean {
  let el: HTMLElement | null = node.parentElement;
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

function getLastVisibleCharRect(root: HTMLElement): DOMRect | null {
  if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') {
    return null;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    textNodes.push(current as Text);
    current = walker.nextNode();
  }

  for (let i = textNodes.length - 1; i >= 0; i--) {
    const node = textNodes[i];
    if (isIgnoredForEndChar(node, root)) continue;
    const value = node.nodeValue;
    if (!value) continue;
    let endIdx = value.length - 1;
    while (endIdx >= 0 && /\s/.test(value[endIdx])) endIdx--;
    if (endIdx < 0) continue;

    // Keep UTF-16 surrogate pairs (e.g. emoji) intact when creating the Range.
    let startIdx = endIdx;
    const code = value.charCodeAt(endIdx);
    if (code >= 0xdc00 && code <= 0xdfff && endIdx > 0) {
      const prev = value.charCodeAt(endIdx - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        startIdx = endIdx - 1;
      }
    }

    try {
      const range = document.createRange();
      range.setStart(node, startIdx);
      range.setEnd(node, endIdx + 1);
      const rect = range.getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        return rect;
      }
    } catch {
      // Ignore Range errors on detached or non-measurable nodes
    }
  }
  return null;
}

/**
 * Pixel distance between the bottom of the scroll viewport and the bottom of
 * the scrollable content. Returns 0 when the container is missing or fits
 * without scrolling.
 */
export function getScrollDistanceFromBottom(scroller: HTMLElement | null): number {
  if (!scroller) return 0;
  return Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
}

/**
 * Determine whether the last visible character (or content bottom) of the final
 * conversation round is currently visible inside `scroller`'s viewport.
 */
export function isConversationEndVisible(
  scroller: HTMLElement | null,
  roundCount: number,
): boolean {
  if (!scroller || roundCount <= 0) return true;
  if (scroller.scrollHeight <= scroller.clientHeight + 2) return true;

  const lastRoundEl = scroller.querySelector<HTMLElement>(
    `[data-acp-round-index="${roundCount - 1}"]`,
  );
  if (!lastRoundEl) {
    // Virtuoso has virtualized away the last round — the user is scrolled well above it.
    return false;
  }

  const scrollerRect = scroller.getBoundingClientRect();
  const lastCharRect = getLastVisibleCharRect(lastRoundEl);
  if (lastCharRect) {
    return (
      lastCharRect.bottom >= scrollerRect.top &&
      lastCharRect.top <= scrollerRect.bottom &&
      lastCharRect.bottom <= scrollerRect.bottom + 4
    );
  }

  const roundRect = lastRoundEl.getBoundingClientRect();
  if (roundRect.height > 0 || roundRect.width > 0) {
    return (
      roundRect.bottom >= scrollerRect.top &&
      roundRect.bottom <= scrollerRect.bottom + 4
    );
  }

  return getScrollDistanceFromBottom(scroller) <= 4;
}
