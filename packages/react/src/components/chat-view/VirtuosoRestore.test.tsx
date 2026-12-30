import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import { acpStore, sessionStore } from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import { PlatformContext, type Platform } from '../../context/PlatformContext';
import { I18nProvider } from '../../i18n';
import { ChatView } from './ChatView';
import { clearSessionScrollStates, getSessionScrollState } from './scrollAnchor';

function makePlatform(): Platform {
  return {
    platform: 'web',
    os: 'linux',
    storage: () => ({
      getItem: async () => null,
      getItemSync: () => null,
      setItem: async () => {},
      removeItem: async () => {},
    }),
    clipboard: { writeText: vi.fn(async () => {}) },
    system: { getLocale: () => 'en-US' },
  };
}

function makeAcpContext() {
  return {
    getClient: () => null,
    agents: [],
    addAgent: vi.fn(async () => {}),
    removeAgent: vi.fn(async () => {}),
    reconnectAgent: vi.fn(async () => {}),
    builtinAgentIds: new Set<string>(),
    isReady: true,
  };
}

function seedLongSession(sessionId: string, roundCount: number) {
  sessionStore.getState().ensureSession(sessionId);
  for (let i = 0; i < roundCount; i++) {
    sessionStore.getState().addMessage(sessionId, {
      id: `${sessionId}-u-${i}`,
      role: 'user',
      timestamp: 1000 + i * 20,
      parts: [{ type: 'content', content: [{ type: 'text', text: `Question ${i}` }] }],
    });
    sessionStore.getState().addMessage(sessionId, {
      id: `${sessionId}-a-${i}`,
      role: 'agent',
      timestamp: 1010 + i * 20,
      parts: [{ type: 'content', content: [{ type: 'text', text: `Answer ${i}` }] }],
    });
  }
}

function attachScrollerDomMetrics(scroller: HTMLElement, viewportHeight: number, itemHeight: number) {
  let scrollTop = 0;
  Object.defineProperty(scroller, 'offsetHeight', { get: () => viewportHeight, configurable: true });
  Object.defineProperty(scroller, 'clientHeight', { get: () => viewportHeight, configurable: true });
  Object.defineProperty(scroller, 'clientWidth', { get: () => 800, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => {
      const list = scroller.querySelector('[data-testid="virtuoso-item-list"]') as HTMLElement | null;
      if (!list) return viewportHeight;
      const pt = parseFloat(list.style.paddingTop || '0') || 0;
      const pb = parseFloat(list.style.paddingBottom || '0') || 0;
      const items = list.querySelectorAll('[data-index]').length;
      return pt + pb + items * itemHeight;
    },
    configurable: true,
  });
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      const maxTop = Math.max(0, scroller.scrollHeight - viewportHeight);
      scrollTop = Math.max(0, Math.min(maxTop, v));
    },
    configurable: true,
  });
  scroller.scrollTo = ((opts?: ScrollToOptions | number, y?: number) => {
    const next = typeof opts === 'number' ? (y ?? 0) : (opts?.top ?? scrollTop);
    const maxTop = Math.max(0, scroller.scrollHeight - viewportHeight);
    scrollTop = Math.max(0, Math.min(maxTop, next));
    fireEvent.scroll(scroller);
  }) as typeof scroller.scrollTo;
  scroller.scrollBy = ((opts?: ScrollToOptions | number, y?: number) => {
    const delta = typeof opts === 'number' ? (y ?? 0) : (opts?.top ?? 0);
    const maxTop = Math.max(0, scroller.scrollHeight - viewportHeight);
    scrollTop = Math.max(0, Math.min(maxTop, scrollTop + delta));
    fireEvent.scroll(scroller);
  }) as typeof scroller.scrollBy;
}

describe('ChatView with real unmocked react-virtuoso', () => {
  let rectSpy: ReturnType<typeof vi.spyOn> | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    clearSessionScrollStates();
    sessionStore.setState({ sessions: new Map() });
    acpStore.setState({
      agents: new Map(),
      workspaces: new Map(),
      activeSessionId: null,
      pendingAuth: null,
    });
    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('data-testid') === 'virtuoso-scroller') {
          return {
            top: 0,
            bottom: 500,
            left: 0,
            right: 800,
            width: 800,
            height: 500,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          top: 0,
          bottom: 0,
          left: 0,
          right: 0,
          width: 0,
          height: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });
  });

  afterEach(() => {
    rectSpy?.mockRestore();
    rectSpy = null;
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('restores scrolled session with real react-virtuoso without blank screen, crash, or drift across switches', () => {
    const sidA = 'real-virtuoso-a';
    const sidB = 'real-virtuoso-b';
    seedLongSession(sidA, 4);
    seedLongSession(sidB, 4);

    const renderView = (sid: string) => (
      <VirtuosoMockContext.Provider value={{ viewportHeight: 500, itemHeight: 400 }}>
        <PlatformContext.Provider value={makePlatform()}>
          <I18nProvider defaultLocale="en-US">
            <AcpContext.Provider value={makeAcpContext()}>
              <ChatView paneId="pane-real" sessionId={sid} />
            </AcpContext.Provider>
          </I18nProvider>
        </PlatformContext.Provider>
      </VirtuosoMockContext.Provider>
    );

    const { rerender, container } = render(renderView(sidA));
    const scrollerA1 = container.querySelector('[data-testid="virtuoso-scroller"]') as HTMLElement;
    expect(scrollerA1).toBeTruthy();
    attachScrollerDomMetrics(scrollerA1, 500, 400);

    // Let initial bottom mount settle and reveal
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(scrollerA1.style.opacity).toBe('');
    expect(container.querySelectorAll('[data-acp-round-index]').length).toBeGreaterThan(0);

    // User scrolls up into middle of session A (scrollHeight 1600, clientHeight 500 -> maxTop 1100)
    fireEvent.wheel(scrollerA1, { deltaY: -200 });
    scrollerA1.scrollTop = 300;
    fireEvent.scroll(scrollerA1);
    act(() => {
      vi.advanceTimersByTime(50);
    });

    const saved = getSessionScrollState(`pane-real:${sidA}`);
    expect(saved?.mode).toBe('scrolled');
    if (saved?.mode === 'scrolled') {
      expect(saved.virtuosoSnapshot?.ranges.length).toBeGreaterThan(0);
    }
    const expectedScrollTop = scrollerA1.scrollTop;

    // Switch A -> B -> A twice; real react-virtuoso must never crash or leave blank list
    for (let i = 0; i < 2; i++) {
      rerender(renderView(sidB));
      const scrollerB = container.querySelector('[data-testid="virtuoso-scroller"]') as HTMLElement;
      attachScrollerDomMetrics(scrollerB, 500, 400);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(scrollerB.style.opacity).toBe('');
      expect(container.querySelectorAll('[data-acp-round-index]').length).toBeGreaterThan(0);

      rerender(renderView(sidA));
      const scrollerA = container.querySelector('[data-testid="virtuoso-scroller"]') as HTMLElement;
      attachScrollerDomMetrics(scrollerA, 500, 400);
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(scrollerA.style.opacity).toBe('');
      expect(container.querySelectorAll('[data-acp-round-index]').length).toBeGreaterThan(0);
      expect(scrollerA.scrollTop).toBe(expectedScrollTop);
      expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
      expect(getSessionScrollState(`pane-real:${sidA}`)).toEqual(saved);
    }

    // Re-rendering after restore (e.g. new streamed output arriving while user reads
    // scrolled history) must keep items visible and preserve exact scrolled position.
    const scrollerAfter = container.querySelector('[data-testid="virtuoso-scroller"]') as HTMLElement;
    act(() => {
      sessionStore.getState().addMessage(sidA, {
        id: `${sidA}-stream-tail`,
        role: 'agent',
        timestamp: 9999,
        parts: [{ type: 'content', content: [{ type: 'text', text: 'Appended tail chunk' }] }],
      });
    });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(scrollerAfter.style.opacity).toBe('');
    expect(container.querySelectorAll('[data-acp-round-index]').length).toBeGreaterThan(0);
    expect(scrollerAfter.scrollTop).toBe(expectedScrollTop);

    // Clicking scroll-to-bottom after restore settles cleanly to bottom
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
    expect(getSessionScrollState(`pane-real:${sidA}`)?.mode).toBe('bottom');
  });

  it('falls back cleanly without crashing when viewport width changes before returning to a scrolled session', () => {
    const sidA = 'real-virtuoso-resize-a';
    const sidB = 'real-virtuoso-resize-b';
    seedLongSession(sidA, 4);
    seedLongSession(sidB, 4);

    const renderView = (sid: string) => (
      <VirtuosoMockContext.Provider value={{ viewportHeight: 500, itemHeight: 400 }}>
        <PlatformContext.Provider value={makePlatform()}>
          <I18nProvider defaultLocale="en-US">
            <AcpContext.Provider value={makeAcpContext()}>
              <ChatView paneId="pane-real-resize" sessionId={sid} />
            </AcpContext.Provider>
          </I18nProvider>
        </PlatformContext.Provider>
      </VirtuosoMockContext.Provider>
    );

    const { rerender, container } = render(renderView(sidA));
    const scrollerA1 = container.querySelector('[data-testid="virtuoso-scroller"]') as HTMLElement;
    attachScrollerDomMetrics(scrollerA1, 500, 400);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    fireEvent.wheel(scrollerA1, { deltaY: -200 });
    scrollerA1.scrollTop = 300;
    fireEvent.scroll(scrollerA1);
    act(() => {
      vi.advanceTimersByTime(50);
    });

    // Switch to B and simulate container width changing from 800 -> 500
    rerender(renderView(sidB));
    const wrapper = container.querySelector('[class*="acpMessageListWrapper"]') as HTMLElement;
    if (wrapper) {
      Object.defineProperty(wrapper, 'clientWidth', { get: () => 500, configurable: true });
    }
    const scrollerB = container.querySelector('[data-testid="virtuoso-scroller"]') as HTMLElement;
    attachScrollerDomMetrics(scrollerB, 500, 400);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    // Return to A: snapshot width mismatches -> semantic fallback mounts without crash or blank screen
    rerender(renderView(sidA));
    const scrollerA2 = container.querySelector('[data-testid="virtuoso-scroller"]') as HTMLElement;
    attachScrollerDomMetrics(scrollerA2, 500, 400);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(scrollerA2.style.opacity).toBe('');
    expect(container.querySelectorAll('[data-acp-round-index]').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });
});
