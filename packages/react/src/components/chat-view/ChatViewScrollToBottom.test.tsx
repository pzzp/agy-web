import React, { forwardRef, useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { acpStore, sessionStore } from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import { PlatformContext, type Platform } from '../../context/PlatformContext';
import { I18nProvider } from '../../i18n';
import { ChatView } from './ChatView';

interface MockVirtuosoHarness {
  scroller: HTMLDivElement | null;
  atBottomStateChange?: (atBottom: boolean) => void;
  totalListHeightChanged?: (height: number) => void;
  scrollToIndex: ReturnType<typeof vi.fn>;
}

const mockHarness: MockVirtuosoHarness = {
  scroller: null,
  scrollToIndex: vi.fn(),
};

vi.mock('react-virtuoso', () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    {
      data,
      itemContent,
      firstItemIndex = 0,
      scrollerRef,
      atBottomStateChange,
      totalListHeightChanged,
    }: {
      data: unknown[];
      itemContent: (index: number, item: unknown) => React.ReactNode;
      firstItemIndex?: number;
      scrollerRef?: (el: HTMLElement | Window | null) => void;
      atBottomStateChange?: (atBottom: boolean) => void;
      totalListHeightChanged?: (height: number) => void;
    },
    ref,
  ) {
    mockHarness.atBottomStateChange = atBottomStateChange;
    mockHarness.totalListHeightChanged = totalListHeightChanged;
    useImperativeHandle(ref, () => ({
      scrollToIndex: mockHarness.scrollToIndex,
    }));
    return (
      <div
        data-testid="mock-virtuoso-scroller"
        ref={(node) => {
          mockHarness.scroller = node;
          scrollerRef?.(node);
        }}
      >
        {data.map((item, idx) => (
          <div key={idx}>{itemContent(firstItemIndex + idx, item)}</div>
        ))}
      </div>
    );
  }),
}));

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

function configureScrollerGeometry(
  scroller: HTMLDivElement,
  initial: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  let { scrollHeight, clientHeight, scrollTop } = initial;
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => scrollHeight,
    configurable: true,
  });
  Object.defineProperty(scroller, 'clientHeight', {
    get: () => clientHeight,
    configurable: true,
  });
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      const maxTop = Math.max(0, scrollHeight - clientHeight);
      scrollTop = Math.max(0, Math.min(v, maxTop));
    },
    configurable: true,
  });
  scroller.scrollTo = ((optsOrX?: ScrollToOptions | number, y?: number) => {
    const targetTop =
      typeof optsOrX === 'number' ? (y ?? 0) : (optsOrX?.top ?? scrollTop);
    const maxTop = Math.max(0, scrollHeight - clientHeight);
    scrollTop = Math.max(0, Math.min(targetTop, maxTop));
  }) as typeof scroller.scrollTo;

  return {
    setScrollHeight(next: number) {
      scrollHeight = next;
    },
    setClientHeight(next: number) {
      clientHeight = next;
    },
    setScrollTop(next: number) {
      scrollTop = next;
    },
    getScrollTop() {
      return scrollTop;
    },
  };
}

function seedSession(sessionId: string, opts?: { streaming?: boolean }) {
  sessionStore.getState().ensureSession(sessionId);
  sessionStore.getState().addMessage(sessionId, {
    id: 'u1',
    role: 'user',
    timestamp: 1000,
    parts: [{ type: 'content', content: [{ type: 'text', text: 'Analyze performance' }] }],
  });
  sessionStore.getState().addMessage(sessionId, {
    id: 'a1',
    role: 'agent',
    timestamp: 2000,
    parts: [{ type: 'content', content: [{ type: 'text', text: 'Long streaming reply...' }] }],
  });
  if (opts?.streaming) {
    sessionStore.getState().setForegroundActivity(sessionId, { state: 'running' });
  }
}

function renderChat(sessionId: string) {
  return render(
    <PlatformContext.Provider value={makePlatform()}>
      <I18nProvider defaultLocale="en-US">
        <AcpContext.Provider value={makeAcpContext()}>
          <ChatView sessionId={sessionId} />
        </AcpContext.Provider>
      </I18nProvider>
    </PlatformContext.Provider>,
  );
}

describe('ChatView scroll-to-bottom button', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockHarness.scroller = null;
    mockHarness.atBottomStateChange = undefined;
    mockHarness.totalListHeightChanged = undefined;
    mockHarness.scrollToIndex = vi.fn();

    sessionStore.setState({ sessions: new Map() });
    acpStore.setState({
      agents: new Map(),
      workspaces: new Map(),
      activeSessionId: null,
      pendingAuth: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows the button when scrolling up even if Virtuoso never fires atBottomStateChange(false), and hides it upon returning to bottom', () => {
    const sid = 'sess-scroll-1';
    seedSession(sid, { streaming: true });
    renderChat(sid);

    const scroller = mockHarness.scroller!;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    // Establish initial bottom scroll baseline
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // Scroll up without Virtuoso emitting atBottomStateChange(false)
    fireEvent.wheel(scroller, { deltaY: -120 });
    geom.setScrollTop(900);
    fireEvent.scroll(scroller);

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();

    // Scroll back down to bottom
    geom.setScrollTop(1500);
    fireEvent.scroll(scroller);

    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
  });

  it('ignores a stale Virtuoso atBottomStateChange(true) while the scroller is still above the bottom', () => {
    const sid = 'sess-scroll-2';
    seedSession(sid, { streaming: true });
    renderChat(sid);

    const scroller = mockHarness.scroller!;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    fireEvent.scroll(scroller);

    fireEvent.wheel(scroller, { deltaY: -120 });
    geom.setScrollTop(800);
    fireEvent.scroll(scroller);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();

    // Simulate Virtuoso delivering a stale 50ms-debounced atBottom=true
    act(() => {
      mockHarness.atBottomStateChange?.(true);
    });

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it('reveals the button when streaming content grows below the viewport without a scroll event', () => {
    const sid = 'sess-scroll-3';
    seedSession(sid, { streaming: true });
    renderChat(sid);

    const scroller = mockHarness.scroller!;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1480, // 20px from bottom (within 40px threshold)
    });
    fireEvent.wheel(scroller, { deltaY: -40 });
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // Streaming appends more output, increasing scrollHeight without moving scrollTop
    geom.setScrollHeight(2400);
    act(() => {
      mockHarness.totalListHeightChanged?.(2400);
    });

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it('shows the button after the settle window when a streaming session opens off-bottom and never emits atBottomStateChange', () => {
    const sid = 'sess-scroll-4';
    seedSession(sid, { streaming: true });
    renderChat(sid);

    const scroller = mockHarness.scroller!;
    configureScrollerGeometry(scroller, {
      scrollHeight: 3000,
      clientHeight: 500,
      scrollTop: 1200,
    });

    // Notify layout measurement (e.g., initial Virtuoso totalListHeightChanged)
    act(() => {
      mockHarness.totalListHeightChanged?.(3000);
    });
    // Does not flicker synchronously before the settle window expires
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // Subsequent streaming chunks must not starve the settle timer
    act(() => {
      vi.advanceTimersByTime(120);
      mockHarness.totalListHeightChanged?.(3100);
      vi.advanceTimersByTime(100);
    });

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it('clicking the button during streaming jumps to the real DOM bottom and hides the button', () => {
    const sid = 'sess-scroll-5';
    seedSession(sid, { streaming: true });
    renderChat(sid);

    const scroller = mockHarness.scroller!;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 2600,
      clientHeight: 500,
      scrollTop: 2100,
    });
    fireEvent.scroll(scroller);

    fireEvent.wheel(scroller, { deltaY: -120 });
    geom.setScrollTop(1000);
    fireEvent.scroll(scroller);

    const button = screen.getByRole('button', { name: 'Scroll to bottom' });
    fireEvent.click(button);

    expect(mockHarness.scrollToIndex).toHaveBeenCalledWith({
      index: 'LAST',
      align: 'end',
      behavior: 'auto',
    });
    expect(geom.getScrollTop()).toBe(2100);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
  });
});
