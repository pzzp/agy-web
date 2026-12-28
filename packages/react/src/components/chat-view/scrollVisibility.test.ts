import { describe, expect, it, vi, afterEach } from 'vitest';
import { getScrollDistanceFromBottom, isConversationEndVisible } from './scrollVisibility';

function makeRect(top: number, bottom: number, left = 0, width = 100): DOMRect {
  return {
    top,
    bottom,
    left,
    right: left + width,
    width,
    height: Math.max(0, bottom - top),
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function makeScrollableContainer(opts: {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  viewportTop?: number;
  viewportBottom?: number;
}) {
  const scroller = document.createElement('div');
  Object.defineProperty(scroller, 'scrollHeight', { value: opts.scrollHeight, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { value: opts.clientHeight, configurable: true });
  Object.defineProperty(scroller, 'scrollTop', { value: opts.scrollTop, configurable: true });
  scroller.getBoundingClientRect = () =>
    makeRect(opts.viewportTop ?? 0, opts.viewportBottom ?? opts.clientHeight);
  return scroller;
}

describe('isConversationEndVisible', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns true for empty conversations or non-scrollable lists', () => {
    const scroller = makeScrollableContainer({ scrollHeight: 400, clientHeight: 600, scrollTop: 0 });
    expect(isConversationEndVisible(null, 3)).toBe(true);
    expect(isConversationEndVisible(scroller, 0)).toBe(true);
    expect(isConversationEndVisible(scroller, 2)).toBe(true);
  });

  it('returns false when Virtuoso has virtualized away the last round', () => {
    const scroller = makeScrollableContainer({ scrollHeight: 2000, clientHeight: 500, scrollTop: 100 });
    const earlierRound = document.createElement('div');
    earlierRound.setAttribute('data-acp-round-index', '0');
    scroller.appendChild(earlierRound);

    expect(isConversationEndVisible(scroller, 5)).toBe(false);
  });

  it('returns true when the last non-whitespace character is visible even if trailing padding/footer is below the viewport', () => {
    const scroller = makeScrollableContainer({
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1440,
      viewportTop: 100,
      viewportBottom: 600,
    });
    const lastRound = document.createElement('div');
    lastRound.setAttribute('data-acp-round-index', '2');
    const p = document.createElement('p');
    p.textContent = 'Final answer line.   ';
    const copyBtn = document.createElement('button');
    copyBtn.textContent = 'Copy';
    lastRound.appendChild(p);
    lastRound.appendChild(copyBtn);
    scroller.appendChild(lastRound);

    // Measure character "." inside `p` (ignoring trailing spaces and the Copy button)
    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = origCreateRange();
      range.getBoundingClientRect = () => makeRect(570, 592, 20, 8);
      return range;
    });

    expect(isConversationEndVisible(scroller, 3)).toBe(true);
  });

  it('returns false when the last character is scrolled below the viewport', () => {
    const scroller = makeScrollableContainer({
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1200,
      viewportTop: 100,
      viewportBottom: 600,
    });
    const lastRound = document.createElement('div');
    lastRound.setAttribute('data-acp-round-index', '2');
    const p = document.createElement('p');
    p.textContent = 'Long message extending past viewport.';
    lastRound.appendChild(p);
    scroller.appendChild(lastRound);

    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = origCreateRange();
      range.getBoundingClientRect = () => makeRect(620, 642, 20, 8);
      return range;
    });

    expect(isConversationEndVisible(scroller, 3)).toBe(false);
  });

  it('falls back to the last round bounding rect when no measurable text node exists', () => {
    const scroller = makeScrollableContainer({
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1480,
      viewportTop: 0,
      viewportBottom: 500,
    });
    const lastRound = document.createElement('div');
    lastRound.setAttribute('data-acp-round-index', '1');
    const img = document.createElement('img');
    lastRound.appendChild(img);
    lastRound.getBoundingClientRect = () => makeRect(320, 490);
    scroller.appendChild(lastRound);

    expect(isConversationEndVisible(scroller, 2)).toBe(true);

    lastRound.getBoundingClientRect = () => makeRect(320, 560);
    expect(isConversationEndVisible(scroller, 2)).toBe(false);
  });
});

describe('getScrollDistanceFromBottom', () => {
  it('returns 0 for null or non-scrollable containers and clamps overscroll to 0', () => {
    expect(getScrollDistanceFromBottom(null)).toBe(0);
    expect(
      getScrollDistanceFromBottom(
        makeScrollableContainer({ scrollHeight: 400, clientHeight: 600, scrollTop: 0 }),
      ),
    ).toBe(0);
    expect(
      getScrollDistanceFromBottom(
        makeScrollableContainer({ scrollHeight: 1200, clientHeight: 500, scrollTop: 720 }),
      ),
    ).toBe(0);
  });

  it('returns exact pixel distance remaining below the viewport', () => {
    const scroller = makeScrollableContainer({
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1120,
    });
    expect(getScrollDistanceFromBottom(scroller)).toBe(380);
  });
});
