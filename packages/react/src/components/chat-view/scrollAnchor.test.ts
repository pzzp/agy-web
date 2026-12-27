import { describe, expect, it } from 'vitest';
import {
  alignRoundToViewportTop,
  captureScrollAnchor,
  findTopVisibleRoundIndex,
  restoreScrollAnchor,
} from './scrollAnchor';

function makeRect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('scrollAnchor', () => {
  it('captures the topmost visible round and compensates scrollTop to hold it pixel-steady after prepend', () => {
    const scroller = document.createElement('div');
    let scrollTop = 120;
    let scrollHeight = 2000;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
      configurable: true,
    });
    Object.defineProperty(scroller, 'scrollHeight', {
      get: () => scrollHeight,
      configurable: true,
    });
    scroller.getBoundingClientRect = () => makeRect(100, 500);

    const r449 = document.createElement('div');
    r449.setAttribute('data-acp-round-index', '449');
    r449.getBoundingClientRect = () => makeRect(20, 70); // scrolled above viewport (bottom=90 <= 104)

    const r450 = document.createElement('div');
    r450.setAttribute('data-acp-round-index', '450');
    let r450Top = 135; // 35px below scroller top
    r450.getBoundingClientRect = () => makeRect(r450Top, 300);

    scroller.appendChild(r449);
    scroller.appendChild(r450);

    const anchor = captureScrollAnchor(scroller);
    expect(anchor).toEqual({
      roundIndex: 450,
      offsetFromScrollerTop: 35,
      scrollHeight: 2000,
      scrollTop: 120,
    });

    // Simulate variable-height prepends pushing r450 down by 1420px
    scrollHeight = 3420;
    r450Top = 135 + 1420;

    expect(restoreScrollAnchor(scroller, anchor)).toBe(true);
    expect(scrollTop).toBe(120 + 1420);
  });

  it('falls back to scrollHeight delta when the anchored round is temporarily virtualized', () => {
    const scroller = document.createElement('div');
    let scrollTop = 80;
    let scrollHeight = 1500;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = v;
      },
      configurable: true,
    });
    Object.defineProperty(scroller, 'scrollHeight', {
      get: () => scrollHeight,
      configurable: true,
    });
    scroller.getBoundingClientRect = () => makeRect(0, 600);

    const r10 = document.createElement('div');
    r10.setAttribute('data-acp-round-index', '10');
    r10.getBoundingClientRect = () => makeRect(20, 200);
    scroller.appendChild(r10);

    const anchor = captureScrollAnchor(scroller);
    // Remove r10 to simulate virtualization and grow scrollHeight by 900px
    scroller.removeChild(r10);
    scrollHeight = 2400;

    expect(restoreScrollAnchor(scroller, anchor)).toBe(true);
    expect(scrollTop).toBe(980);
  });

  it('alignRoundToViewportTop positions the target round user prompt cleanly at topPadding below viewport top', () => {
    const scroller = document.createElement('div');
    let scrollTop = 500;
    const maxScrollTop = 2000;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(maxScrollTop, v));
      },
      configurable: true,
    });
    scroller.getBoundingClientRect = () => makeRect(100, 600);

    const r7 = document.createElement('div');
    r7.setAttribute('data-acp-round-index', '7');
    let r7Top = 450; // currently 350px below scroller top (100)
    r7.getBoundingClientRect = () => makeRect(r7Top, 1800);
    scroller.appendChild(r7);

    // Missing round returns not_mounted
    expect(alignRoundToViewportTop(scroller, 99, 16)).toBe('not_mounted');

    // Moves scrollTop by delta = 450 - (100 + 16) = +334 so r7 lands at top + 16px
    expect(alignRoundToViewportTop(scroller, 7, 16)).toBe('adjusted');
    expect(scrollTop).toBe(834);

    // Once at top + 16px, subsequent check reports aligned without moving
    r7Top = 116;
    expect(alignRoundToViewportTop(scroller, 7, 16)).toBe('aligned');
    expect(scrollTop).toBe(834);

    // When clamped at maxScrollTop (e.g. short final round at bottom), reports aligned cleanly
    scrollTop = maxScrollTop;
    r7Top = 520;
    expect(alignRoundToViewportTop(scroller, 7, 16)).toBe('aligned');
    expect(scrollTop).toBe(maxScrollTop);
  });

  it('findTopVisibleRoundIndex identifies the round starting at the top of the viewport', () => {
    const scroller = document.createElement('div');
    scroller.getBoundingClientRect = () => makeRect(100, 600);

    const r4 = document.createElement('div');
    r4.setAttribute('data-acp-round-index', '4');
    r4.getBoundingClientRect = () => makeRect(-400, 510); // bottom = 110 (<= 124, scrolled past top)

    const r5 = document.createElement('div');
    r5.setAttribute('data-acp-round-index', '5');
    r5.getBoundingClientRect = () => makeRect(116, 420); // cleanly at top of viewport

    const r6 = document.createElement('div');
    r6.setAttribute('data-acp-round-index', '6');
    r6.getBoundingClientRect = () => makeRect(560, 800); // below r5

    scroller.appendChild(r4);
    scroller.appendChild(r5);
    scroller.appendChild(r6);

    expect(findTopVisibleRoundIndex(scroller, 24)).toBe(5);
  });
});
