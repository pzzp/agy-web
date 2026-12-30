import React, { forwardRef, useImperativeHandle } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { acpStore, sessionStore } from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import { PlatformContext, type Platform } from '../../context/PlatformContext';
import { I18nProvider } from '../../i18n';
import { ChatView } from './ChatView';
import {
  alignViewportBottomAnchor,
  captureViewportBottomAnchor,
  clearSessionScrollStates,
  getSessionScrollState,
  setSessionScrollState,
} from './scrollAnchor';

interface MockVirtuosoHarness {
  scroller: HTMLDivElement | null;
  atBottomStateChange?: (atBottom: boolean) => void;
  totalListHeightChanged?: (height: number) => void;
  scrollToIndex: ReturnType<typeof vi.fn>;
  lastRestoreStateFrom?: { ranges: Array<{ startIndex: number; endIndex: number; size: number }>; scrollTop: number };
  lastInitialTopMostItemIndex?: unknown;
  getStateResult?: { ranges: Array<{ startIndex: number; endIndex: number; size: number }>; scrollTop: number } | null;
}

const mockHarness: MockVirtuosoHarness = {
  scroller: null,
  scrollToIndex: vi.fn(),
  lastRestoreStateFrom: undefined,
  lastInitialTopMostItemIndex: undefined,
  getStateResult: null,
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
      context,
      components,
      style,
      restoreStateFrom,
      initialTopMostItemIndex,
    }: {
      data: unknown[];
      itemContent: (index: number, item: unknown) => React.ReactNode;
      firstItemIndex?: number;
      scrollerRef?: (el: HTMLElement | Window | null) => void;
      atBottomStateChange?: (atBottom: boolean) => void;
      totalListHeightChanged?: (height: number) => void;
      context?: unknown;
      components?: { Header?: React.ComponentType<{ context?: unknown }> };
      style?: React.CSSProperties;
      restoreStateFrom?: { ranges: Array<{ startIndex: number; endIndex: number; size: number }>; scrollTop: number };
      initialTopMostItemIndex?: unknown;
    },
    ref,
  ) {
    mockHarness.atBottomStateChange = atBottomStateChange;
    mockHarness.totalListHeightChanged = totalListHeightChanged;
    mockHarness.lastRestoreStateFrom = restoreStateFrom;
    mockHarness.lastInitialTopMostItemIndex = initialTopMostItemIndex;
    useImperativeHandle(ref, () => ({
      scrollToIndex: mockHarness.scrollToIndex,
      getState: (cb: (state: { ranges: Array<{ startIndex: number; endIndex: number; size: number }>; scrollTop: number }) => void) => {
        if (mockHarness.getStateResult) {
          cb(mockHarness.getStateResult);
        }
      },
    }));
    const Header = components?.Header;
    return (
      <div
        data-testid="mock-virtuoso-scroller"
        style={style}
        ref={(node) => {
          mockHarness.scroller = node;
          scrollerRef?.(node);
        }}
      >
        {Header ? <Header context={context} /> : null}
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
    clearSessionScrollStates();
    mockHarness.scroller = null;
    mockHarness.atBottomStateChange = undefined;
    mockHarness.totalListHeightChanged = undefined;
    mockHarness.scrollToIndex = vi.fn();
    mockHarness.lastRestoreStateFrom = undefined;
    mockHarness.lastInitialTopMostItemIndex = undefined;
    mockHarness.getStateResult = null;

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

  it('clicking the button in an idle long session settles to real bottom, updates state to bottom, and does not revert after 200ms', () => {
    const sid = 'sess-idle-bottom-click';
    seedSession(sid, { streaming: false });
    render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-idle" sessionId={sid} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const scroller = mockHarness.scroller!;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 3000,
      clientHeight: 500,
      scrollTop: 2500,
    });
    fireEvent.scroll(scroller);

    // Scroll up far from bottom
    fireEvent.wheel(scroller, { deltaY: -200 });
    geom.setScrollTop(400);
    fireEvent.scroll(scroller);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    expect(getSessionScrollState(`pane-idle:${sid}`)?.mode).toBe('scrolled');

    // Click scroll-to-bottom button; simulate Virtuoso mounting taller bottom items mid-settle
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    geom.setScrollHeight(3600);
    fireEvent.scroll(scroller);

    act(() => {
      vi.advanceTimersByTime(350);
    });

    expect(geom.getScrollTop()).toBe(3100);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
    expect(getSessionScrollState(`pane-idle:${sid}`)?.mode).toBe('bottom');

    // Subsequent scrollHeight shrink (e.g. Virtuoso re-measuring an earlier item shorter)
    // clamps scrollTop downward while remaining at bottom; must not flip back to 'scrolled'.
    geom.setScrollHeight(3400);
    geom.setScrollTop(2900);
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
    expect(getSessionScrollState(`pane-idle:${sid}`)?.mode).toBe('bottom');
  });

  it('preserves scrolled position when switching to a subagent and back, and follows latest output when returned to bottom', () => {
    const mainSid = 'sess-main-scroll';
    const subSid = 'sess-sub-scroll';
    seedSession(mainSid, { streaming: true });
    seedSession(subSid);

    const { rerender } = render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-1" sessionId={mainSid} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const mainScroller1 = mockHarness.scroller!;
    const mainGeom1 = configureScrollerGeometry(mainScroller1, {
      scrollHeight: 2400,
      clientHeight: 500,
      scrollTop: 1900,
    });
    fireEvent.scroll(mainScroller1);

    // User scrolls up in main session -> scroll-to-bottom button appears & state becomes 'scrolled'
    fireEvent.wheel(mainScroller1, { deltaY: -160 });
    mainGeom1.setScrollTop(760);
    fireEvent.scroll(mainScroller1);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    expect(getSessionScrollState(`pane-1:${mainSid}`)?.mode).toBe('scrolled');

    // Drill into subagent -> starts fresh at bottom with no scroll-to-bottom button
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-1" sessionId={subSid} isSubagent={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // Background model output arrives on main session while viewing subagent
    act(() => {
      sessionStore.getState().addMessage(mainSid, {
        id: 'a2',
        role: 'agent',
        timestamp: 3000,
        parts: [{ type: 'content', content: [{ type: 'text', text: 'New streamed reply' }] }],
      });
    });

    // Return to main session -> stays in 'scrolled' state with scroll-to-bottom button visible
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-1" sessionId={mainSid} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    const restoredState = getSessionScrollState(`pane-1:${mainSid}`);
    expect(restoredState?.mode).toBe('scrolled');
    if (restoredState?.mode === 'scrolled') {
      expect(restoredState.anchor.fallbackScrollTop).toBe(760);
    }

    // Click scroll-to-bottom button -> state transitions back to 'bottom'
    const mainScroller2 = mockHarness.scroller!;
    const mainGeom2 = configureScrollerGeometry(mainScroller2, {
      scrollHeight: 2800,
      clientHeight: 500,
      scrollTop: 760,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    expect(mainGeom2.getScrollTop()).toBe(2300);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
    expect(getSessionScrollState(`pane-1:${mainSid}`)?.mode).toBe('bottom');

    // Switch away and back while in 'bottom' mode -> opens pinned at latest bottom
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-1" sessionId={subSid} isSubagent={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-1" sessionId={mainSid} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
  });

  it('keeps split panes viewing the same session completely independent', () => {
    const sid = 'sess-split-independent';
    seedSession(sid);

    render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <div>
              <ChatView paneId="pane-a" sessionId={sid} />
              <ChatView paneId="pane-b" sessionId={sid} />
            </div>
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const scrollers = screen.getAllByTestId('mock-virtuoso-scroller') as HTMLDivElement[];
    expect(scrollers).toHaveLength(2);
    const geomA = configureScrollerGeometry(scrollers[0], {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    configureScrollerGeometry(scrollers[1], {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    fireEvent.scroll(scrollers[0]);
    fireEvent.scroll(scrollers[1]);

    // Scroll pane-a up while leaving pane-b at bottom
    fireEvent.wheel(scrollers[0], { deltaY: -120 });
    geomA.setScrollTop(600);
    fireEvent.scroll(scrollers[0]);

    expect(getSessionScrollState(`pane-a:${sid}`)?.mode).toBe('scrolled');
    expect(getSessionScrollState(`pane-b:${sid}`)?.mode).toBe('bottom');
    // Only pane-a shows the scroll-to-bottom button
    expect(screen.getAllByRole('button', { name: 'Scroll to bottom' })).toHaveLength(1);
  });

  it('pins the bottom-right visible character across viewport reflow/resize and enforces LRU cap', () => {
    const scroller = document.createElement('div');
    const round = document.createElement('div');
    round.setAttribute('data-acp-round-index', '3');
    const para = document.createElement('p');
    const textNode = document.createTextNode('ABCDEFGHIJ');
    para.appendChild(textNode);
    round.appendChild(para);
    scroller.appendChild(round);
    document.body.appendChild(scroller);

    let scrollTop = 500;
    const scrollHeight = 2000;
    const clientHeight = 400;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => scrollHeight, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { get: () => clientHeight, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(v, scrollHeight - clientHeight));
      },
      configurable: true,
    });

    const mkRect = (top: number, height: number): DOMRect =>
      ({
        top,
        bottom: top + height,
        left: 0,
        right: 300,
        width: 300,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;

    // Viewport spans y=[100, 500]; simulate reflow shifting text down by `reflowShift`.
    let reflowShift = 0;
    scroller.getBoundingClientRect = () => mkRect(100, 400);
    round.getBoundingClientRect = () => mkRect(200 + reflowShift - (scrollTop - 500), 400);
    para.getBoundingClientRect = () => mkRect(260 + reflowShift - (scrollTop - 500), 300);

    // Mock Range.getBoundingClientRect: each character sits on its own 40px line.
    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const r = origCreateRange();
      let startOff = 0;
      let endOff = 10;
      const origSetStart = r.setStart.bind(r);
      const origSetEnd = r.setEnd.bind(r);
      const origSelect = r.selectNodeContents.bind(r);
      r.setStart = (node, off) => {
        startOff = off;
        origSetStart(node, off);
      };
      r.setEnd = (node, off) => {
        endOff = off;
        origSetEnd(node, off);
      };
      r.selectNodeContents = (node) => {
        startOff = 0;
        endOff = node.nodeValue?.length ?? 10;
        origSelect(node);
      };
      r.getBoundingClientRect = () => {
        const deltaScroll = scrollTop - 500;
        if (endOff - startOff === 1) {
          // Char i sits at y = 260 + i * 40 + reflowShift - deltaScroll (height 36)
          return mkRect(260 + startOff * 40 + reflowShift - deltaScroll, 36);
        }
        return mkRect(260 + reflowShift - deltaScroll, 400);
      };
      return r;
    });

    // At scrollTop=500, viewport bottom=500: char 5 has bottom = 260 + 200 + 36 = 496 (<= 500),
    // char 6 has bottom = 536 (> 500). Anchor must lock onto charOffset=5.
    const anchor = captureViewportBottomAnchor(scroller);
    expect(anchor).not.toBeNull();
    expect(anchor!.roundIndex).toBe(3);
    expect(anchor!.blockIndex).toBe(0);
    expect(anchor!.charOffset).toBe(5);

    // Narrow viewport wraps lines above char 5, pushing char 5 bottom from 496 to 676.
    reflowShift = 180;
    const alignResult = alignViewportBottomAnchor(scroller, anchor!);
    expect(alignResult).toBe('adjusted');
    // scrollTop compensated by (676 - 500 = +176) so char 5 bottom sits flush at viewport bottom (500).
    expect(scrollTop).toBe(676);

    // LRU cap evicts oldest beyond 64 entries and keeps recently read keys hot.
    clearSessionScrollStates();
    for (let i = 0; i < 65; i++) {
      if (i === 2) {
        // Touch key-0 after key-1 is inserted so key-1 becomes oldest
        getSessionScrollState('p:0');
      }
      setSessionScrollState(`p:${i}`, { mode: 'bottom' });
    }
    expect(getSessionScrollState('p:0')).toEqual({ mode: 'bottom' });
    expect(getSessionScrollState('p:1')).toBeUndefined();

    document.body.removeChild(scroller);
  });

  it('displays persisted web systemPromptAppend in subagent views and omits it when server reports null', async () => {
    vi.useRealTimers();
    const subSid = 'sub-with-prompt';
    const cliSid = 'main-cli-without-prompt';
    seedSession(subSid);
    seedSession(cliSid);

    const subPlatform: Platform = {
      ...makePlatform(),
      system: { getLocale: () => 'zh-CN' },
      sessionInspector: {
        getRuntime: vi.fn(async () => ({ subagents: [], tasks: [] })),
        getInternalEvents: vi.fn(async (sid) => ({
          events: [],
          rules: [],
          systemPromptAppend:
            sid === subSid ? 'Persisted web prompt inherited by subagent.' : null,
        })),
      },
    };

    const { rerender } = render(
      <PlatformContext.Provider value={subPlatform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView sessionId={subSid} isSubagent={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const headerBtn = await screen.findByRole('button', { name: /系统规则与提示词 \(1\)/ });
    fireEvent.click(headerBtn);
    const webBtn = screen.getByRole('button', { name: /网页端附加系统提示词/ });
    fireEvent.click(webBtn);
    expect(screen.getByText('Persisted web prompt inherited by subagent.')).toBeTruthy();

    // Main session whose DB has systemPromptAppend: null must not falsely display browser default
    rerender(
      <PlatformContext.Provider value={subPlatform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView sessionId={cliSid} isSubagent={false} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: /系统规则与提示词/ })).toBeNull();
  });

  it('does not drift upward across repeated session round-trips and reuses exact Virtuoso snapshot when width matches', () => {
    const sidA = 'sess-roundtrip-a';
    const sidB = 'sess-roundtrip-b';
    seedSession(sidA);
    seedSession(sidB);

    const { rerender } = render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-rt" sessionId={sidA} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const scroller1 = mockHarness.scroller!;
    const geom1 = configureScrollerGeometry(scroller1, {
      scrollHeight: 4000,
      clientHeight: 600,
      scrollTop: 3400,
    });
    fireEvent.scroll(scroller1);

    // User scrolls up to scrollTop=1234 with measured Virtuoso ranges
    mockHarness.getStateResult = {
      ranges: [{ startIndex: 0, endIndex: 0, size: 3900 }],
      scrollTop: 1234,
    };
    fireEvent.wheel(scroller1, { deltaY: -180 });
    geom1.setScrollTop(1234);
    fireEvent.scroll(scroller1);

    const initialSaved = getSessionScrollState(`pane-rt:${sidA}`);
    expect(initialSaved?.mode).toBe('scrolled');
    if (initialSaved?.mode === 'scrolled') {
      expect(initialSaved.virtuosoSnapshot?.scrollTop).toBe(1234);
    }

    // Switch A -> B -> A five times while simulating non-user layout growth &
    // stray scroll / totalListHeightChanged callbacks after each return.
    for (let round = 0; round < 5; round++) {
      rerender(
        <PlatformContext.Provider value={makePlatform()}>
          <I18nProvider defaultLocale="en-US">
            <AcpContext.Provider value={makeAcpContext()}>
              <ChatView paneId="pane-rt" sessionId={sidB} />
            </AcpContext.Provider>
          </I18nProvider>
        </PlatformContext.Provider>,
      );

      rerender(
        <PlatformContext.Provider value={makePlatform()}>
          <I18nProvider defaultLocale="en-US">
            <AcpContext.Provider value={makeAcpContext()}>
              <ChatView paneId="pane-rt" sessionId={sidA} />
            </AcpContext.Provider>
          </I18nProvider>
        </PlatformContext.Provider>,
      );

      // Same-width return reuses exact Virtuoso StateSnapshot directly
      expect(mockHarness.lastRestoreStateFrom).toEqual({
        ranges: [{ startIndex: 0, endIndex: 0, size: 3900 }],
        scrollTop: 1234,
      });
      expect(mockHarness.lastInitialTopMostItemIndex).toBeUndefined();

      // Simulate non-user scroll/layout shift (e.g. Virtuoso measuring earlier items)
      const returnedScroller = mockHarness.scroller!;
      const geomRet = configureScrollerGeometry(returnedScroller, {
        scrollHeight: 4200 + round * 100,
        clientHeight: 600,
        scrollTop: 900 - round * 80,
      });
      act(() => {
        mockHarness.totalListHeightChanged?.(4200 + round * 100);
        mockHarness.atBottomStateChange?.(false);
      });
      geomRet.setScrollTop(800 - round * 80);
      fireEvent.scroll(returnedScroller);

      // Saved anchor & snapshot must remain bit-for-bit unchanged (zero drift)
      const afterSaved = getSessionScrollState(`pane-rt:${sidA}`);
      expect(afterSaved).toEqual(initialSaved);
    }
  });

  it('masks Virtuoso initial mount cycle at opacity 0 and reveals cleanly once settled', () => {
    const sidA = 'sess-reveal-a';
    const sidB = 'sess-reveal-b';
    seedSession(sidA);
    seedSession(sidB);

    const { rerender } = render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-reveal" sessionId={sidA} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    // Give the next mounted scroller real non-zero viewport geometry
    const protoSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('data-testid') === 'mock-virtuoso-scroller') {
          return {
            top: 0,
            bottom: 600,
            left: 0,
            right: 800,
            width: 800,
            height: 600,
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

    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-reveal" sessionId={sidB} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    // Hidden during initial Virtuoso mount settle frames so je(4) blank frames cannot flash
    const scrollerB = mockHarness.scroller!;
    expect(scrollerB.style.opacity).toBe('0');

    // Once animation frames complete, list reveals cleanly to visible (no opacity: 0)
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(scrollerB.style.opacity).toBe('');
    protoSpy.mockRestore();
  });

  it('caches internal events and systemPromptAppend per session so switching back avoids header pop-in', async () => {
    vi.useRealTimers();
    const sidA = 'sess-cache-a';
    const sidB = 'sess-cache-b';
    seedSession(sidA);
    seedSession(sidB);

    const deferred: {
      resolve: ((val: { events: []; rules: []; systemPromptAppend: string }) => void) | null;
    } = { resolve: null };
    let fetchCountA = 0;
    const platform: Platform = {
      ...makePlatform(),
      system: { getLocale: () => 'zh-CN' },
      sessionInspector: {
        getRuntime: vi.fn(async () => ({ subagents: [], tasks: [] })),
        getInternalEvents: vi.fn(async (sid: string) => {
          if (sid === sidA) {
            fetchCountA += 1;
            if (fetchCountA === 1) {
              return { events: [], rules: [], systemPromptAppend: 'Cached web prompt' };
            }
            return new Promise<{ events: []; rules: []; systemPromptAppend: string }>((resolve) => {
              deferred.resolve = resolve;
            });
          }
          return { events: [], rules: [], systemPromptAppend: null };
        }),
      },
    };

    const { rerender } = render(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView sessionId={sidA} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    expect(await screen.findByRole('button', { name: /系统规则与提示词 \(1\)/ })).toBeTruthy();

    // Switch to B (no rules)
    rerender(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView sessionId={sidB} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(screen.queryByRole('button', { name: /系统规则与提示词/ })).toBeNull();

    // Switch back to A: header must render synchronously from cache BEFORE fetch resolves
    rerender(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView sessionId={sidA} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(screen.getByRole('button', { name: /系统规则与提示词 \(1\)/ })).toBeTruthy();

    deferred.resolve?.({ events: [], rules: [], systemPromptAppend: 'Cached web prompt' });
  });
});
