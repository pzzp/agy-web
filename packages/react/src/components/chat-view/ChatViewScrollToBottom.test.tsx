import React from 'react';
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

type ResizeObserverCallbackEntry = { target: Element };
const resizeObserverRecords: Array<{
  callback: (entries: ResizeObserverCallbackEntry[]) => void;
  targets: Set<Element>;
}> = [];

class MockResizeObserver {
  private record: {
    callback: (entries: ResizeObserverCallbackEntry[]) => void;
    targets: Set<Element>;
  };

  constructor(callback: ResizeObserverCallback) {
    this.record = {
      callback: callback as unknown as (entries: ResizeObserverCallbackEntry[]) => void,
      targets: new Set(),
    };
    resizeObserverRecords.push(this.record);
  }

  observe(target: Element) {
    this.record.targets.add(target);
  }

  unobserve(target: Element) {
    this.record.targets.delete(target);
  }

  disconnect() {
    this.record.targets.clear();
  }
}

function triggerResize(target: Element) {
  for (const rec of resizeObserverRecords) {
    if (rec.targets.has(target)) {
      rec.callback([{ target }]);
    }
  }
}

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
  initial: {
    scrollHeight: number;
    clientHeight: number;
    clientWidth?: number;
    scrollTop: number;
  },
) {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let clientWidth = initial.clientWidth ?? 800;
  let scrollTop = initial.scrollTop;

  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => scrollHeight,
    configurable: true,
  });
  Object.defineProperty(scroller, 'clientHeight', {
    get: () => clientHeight,
    configurable: true,
  });
  Object.defineProperty(scroller, 'clientWidth', {
    get: () => clientWidth,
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
    setClientWidth(next: number) {
      clientWidth = next;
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
    id: `${sessionId}-u1`,
    role: 'user',
    timestamp: 1000,
    parts: [{ type: 'content', content: [{ type: 'text', text: 'Analyze performance' }] }],
  });
  sessionStore.getState().addMessage(sessionId, {
    id: `${sessionId}-a1`,
    role: 'agent',
    timestamp: 2000,
    parts: [{ type: 'content', content: [{ type: 'text', text: 'Long streaming reply...' }] }],
  });
  if (opts?.streaming) {
    sessionStore.getState().setForegroundActivity(sessionId, { state: 'running' });
  }
}

function renderChat(
  sessionId: string,
  extra?: Partial<React.ComponentProps<typeof ChatView>>,
) {
  return render(
    <PlatformContext.Provider value={makePlatform()}>
      <I18nProvider defaultLocale="en-US">
        <AcpContext.Provider value={makeAcpContext()}>
          <ChatView sessionId={sessionId} {...extra} />
        </AcpContext.Provider>
      </I18nProvider>
    </PlatformContext.Provider>,
  );
}

describe('ChatView native scroll container and Keep-Alive scroll state', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.useFakeTimers();
    resizeObserverRecords.length = 0;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    clearSessionScrollStates();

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
    globalThis.ResizeObserver = originalResizeObserver;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows the scroll-to-bottom button when scrolling up and hides it upon returning to bottom', () => {
    const sid = 'sess-scroll-1';
    seedSession(sid, { streaming: true });
    renderChat(sid, { paneId: 'pane-1' });

    const scroller = screen.getByTestId('chat-message-list') as HTMLDivElement;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // User scrolls up
    fireEvent.wheel(scroller, { deltaY: -120 });
    geom.setScrollTop(900);
    fireEvent.scroll(scroller);

    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    expect(getSessionScrollState(`pane-1:${sid}`)?.mode).toBe('scrolled');

    // User scrolls back down to bottom
    geom.setScrollTop(1500);
    fireEvent.scroll(scroller);

    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
    expect(getSessionScrollState(`pane-1:${sid}`)?.mode).toBe('bottom');
  });

  it('auto-follows content growth at bottom via ResizeObserver and reveals button without jumping when scrolled up', () => {
    const sid = 'sess-scroll-growth';
    seedSession(sid, { streaming: true });
    renderChat(sid, { paneId: 'pane-growth' });

    const scroller = screen.getByTestId('chat-message-list') as HTMLDivElement;
    const contentEl = scroller.firstElementChild as HTMLDivElement;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 2000,
      clientHeight: 500,
      scrollTop: 1500,
    });
    fireEvent.scroll(scroller);

    // At bottom: content growth auto-follows to new bottom
    geom.setScrollHeight(2400);
    act(() => {
      triggerResize(contentEl);
    });
    expect(geom.getScrollTop()).toBe(1900);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // User scrolls slightly up (still within 40px threshold)
    fireEvent.wheel(scroller, { deltaY: -40 });
    geom.setScrollTop(1880);
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // Streaming appends more content: must NOT jump scrollTop and must reveal button
    geom.setScrollHeight(2800);
    act(() => {
      triggerResize(contentEl);
    });
    expect(geom.getScrollTop()).toBe(1880);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    expect(getSessionScrollState(`pane-growth:${sid}`)?.mode).toBe('scrolled');
  });

  it('clicking the button during streaming or idle snaps synchronously to bottom and updates state', () => {
    const sid = 'sess-idle-bottom-click';
    seedSession(sid, { streaming: false });
    renderChat(sid, { paneId: 'pane-idle' });

    const scroller = screen.getByTestId('chat-message-list') as HTMLDivElement;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 3000,
      clientHeight: 500,
      scrollTop: 2500,
    });
    fireEvent.scroll(scroller);

    fireEvent.wheel(scroller, { deltaY: -200 });
    geom.setScrollTop(400);
    fireEvent.scroll(scroller);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    expect(getSessionScrollState(`pane-idle:${sid}`)?.mode).toBe('scrolled');

    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    expect(geom.getScrollTop()).toBe(2500);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
    expect(getSessionScrollState(`pane-idle:${sid}`)?.mode).toBe('bottom');

    // Subsequent scrollHeight shrink (e.g. collapsing a card) clamps scrollTop downward
    // while remaining at bottom; must stay in 'bottom' mode.
    geom.setScrollHeight(2600);
    geom.setScrollTop(2100);
    fireEvent.scroll(scroller);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
    expect(getSessionScrollState(`pane-idle:${sid}`)?.mode).toBe('bottom');
  });

  it('preserves exact scrollTop and saved anchor untouched across Keep-Alive hide/show cycles and follows background output when at bottom', () => {
    const sid = 'sess-keepalive-cycle';
    seedSession(sid, { streaming: true });

    const { rerender } = renderChat(sid, { paneId: 'pane-ka', isVisible: true });
    const scroller = screen.getByTestId('chat-message-list') as HTMLDivElement;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 3000,
      clientHeight: 600,
      clientWidth: 800,
      scrollTop: 2400,
    });
    fireEvent.scroll(scroller);

    // User scrolls up to 1120
    fireEvent.wheel(scroller, { deltaY: -180 });
    geom.setScrollTop(1120);
    fireEvent.scroll(scroller);
    const savedBeforeHide = getSessionScrollState(`pane-ka:${sid}`);
    expect(savedBeforeHide?.mode).toBe('scrolled');

    // Hide into Keep-Alive pool and stream background output for 5 round trips
    for (let i = 0; i < 5; i++) {
      rerender(
        <PlatformContext.Provider value={makePlatform()}>
          <I18nProvider defaultLocale="en-US">
            <AcpContext.Provider value={makeAcpContext()}>
              <ChatView paneId="pane-ka" sessionId={sid} isVisible={false} />
            </AcpContext.Provider>
          </I18nProvider>
        </PlatformContext.Provider>,
      );

      // Background streaming grows content below viewport while hidden
      geom.setScrollHeight(3200 + i * 200);
      act(() => {
        sessionStore.getState().addMessage(sid, {
          id: `${sid}-bg-${i}`,
          role: 'agent',
          timestamp: 4000 + i,
          parts: [{ type: 'content', content: [{ type: 'text', text: `Background chunk ${i}` }] }],
        });
      });

      // Return to visible at same viewport size: scrollTop & anchor untouched, zero drift
      rerender(
        <PlatformContext.Provider value={makePlatform()}>
          <I18nProvider defaultLocale="en-US">
            <AcpContext.Provider value={makeAcpContext()}>
              <ChatView paneId="pane-ka" sessionId={sid} isVisible={true} />
            </AcpContext.Provider>
          </I18nProvider>
        </PlatformContext.Provider>,
      );

      expect(geom.getScrollTop()).toBe(1120);
      expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
      expect(getSessionScrollState(`pane-ka:${sid}`)).toEqual(savedBeforeHide);
    }

    // Click scroll-to-bottom -> transition to 'bottom' mode
    fireEvent.click(screen.getByRole('button', { name: 'Scroll to bottom' }));
    expect(getSessionScrollState(`pane-ka:${sid}`)?.mode).toBe('bottom');
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // Hide while in 'bottom' mode, stream new output in background, then return:
    // must snap synchronously before paint to the latest bottom output.
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-ka" sessionId={sid} isVisible={false} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    geom.setScrollHeight(5000);
    act(() => {
      sessionStore.getState().addMessage(sid, {
        id: `${sid}-bg-latest`,
        role: 'agent',
        timestamp: 9000,
        parts: [{ type: 'content', content: [{ type: 'text', text: 'Latest background output' }] }],
      });
    });

    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-ka" sessionId={sid} isVisible={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(geom.getScrollTop()).toBe(4400);
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
  });

  it('re-aligns the saved bottom anchor when viewport resizes while hidden in Keep-Alive', () => {
    const sid = 'sess-keepalive-resize';
    seedSession(sid);

    const { rerender } = renderChat(sid, { paneId: 'pane-ka-resize', isVisible: true });
    const scroller = screen.getByTestId('chat-message-list') as HTMLDivElement;
    const geom = configureScrollerGeometry(scroller, {
      scrollHeight: 3000,
      clientHeight: 600,
      clientWidth: 800,
      scrollTop: 2400,
    });
    fireEvent.scroll(scroller);

    fireEvent.wheel(scroller, { deltaY: -180 });
    geom.setScrollTop(900);
    fireEvent.scroll(scroller);
    expect(getSessionScrollState(`pane-ka-resize:${sid}`)?.mode).toBe('scrolled');

    // Hide slot, then change viewport width while hidden
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-ka-resize" sessionId={sid} isVisible={false} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    geom.setClientWidth(520);
    geom.setScrollTop(400); // simulate drift if browser reflowed hidden container
    act(() => {
      triggerResize(scroller);
    });
    // Hidden ResizeObserver must ignore resize until slot becomes visible
    expect(geom.getScrollTop()).toBe(400);

    // Become visible: synchronously aligns to saved anchor (fallbackScrollTop=900 in jsdom)
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-ka-resize" sessionId={sid} isVisible={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(geom.getScrollTop()).toBe(900);
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
  });

  it('restores saved scrolled state synchronously on cold remount after LRU eviction without hiding opacity', () => {
    const mainSid = 'sess-cold-main';
    const otherSid = 'sess-cold-other';
    seedSession(mainSid);
    seedSession(otherSid);

    const { rerender } = renderChat(mainSid, { paneId: 'pane-cold' });
    const scroller1 = screen.getByTestId('chat-message-list') as HTMLDivElement;
    const geom1 = configureScrollerGeometry(scroller1, {
      scrollHeight: 2400,
      clientHeight: 500,
      scrollTop: 1900,
    });
    fireEvent.scroll(scroller1);

    fireEvent.wheel(scroller1, { deltaY: -160 });
    geom1.setScrollTop(760);
    fireEvent.scroll(scroller1);
    expect(getSessionScrollState(`pane-cold:${mainSid}`)?.mode).toBe('scrolled');

    // Switch sessionId on the same ChatView instance (simulates cold load / eviction)
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-cold" sessionId={otherSid} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

    // Return to mainSid: immediately visible (no opacity: 0 masking) in scrolled mode
    rerender(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView paneId="pane-cold" sessionId={mainSid} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );
    const scroller2 = screen.getByTestId('chat-message-list') as HTMLDivElement;
    expect(scroller2.style.opacity).toBe('');
    expect(screen.getByRole('button', { name: 'Scroll to bottom' })).toBeTruthy();
    const restored = getSessionScrollState(`pane-cold:${mainSid}`);
    expect(restored?.mode).toBe('scrolled');
    if (restored?.mode === 'scrolled') {
      expect(restored.anchor.fallbackScrollTop).toBe(760);
    }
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

    const scrollers = screen.getAllByTestId('chat-message-list') as HTMLDivElement[];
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

    let reflowShift = 0;
    scroller.getBoundingClientRect = () => mkRect(100, 400);
    round.getBoundingClientRect = () => mkRect(200 + reflowShift - (scrollTop - 500), 400);
    para.getBoundingClientRect = () => mkRect(260 + reflowShift - (scrollTop - 500), 300);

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
          return mkRect(260 + startOff * 40 + reflowShift - deltaScroll, 36);
        }
        return mkRect(260 + reflowShift - deltaScroll, 400);
      };
      return r;
    });

    const anchor = captureViewportBottomAnchor(scroller);
    expect(anchor).not.toBeNull();
    expect(anchor!.roundIndex).toBe(3);
    expect(anchor!.blockIndex).toBe(0);
    expect(anchor!.charOffset).toBe(5);

    reflowShift = 180;
    const alignResult = alignViewportBottomAnchor(scroller, anchor!);
    expect(alignResult).toBe('adjusted');
    expect(scrollTop).toBe(676);

    clearSessionScrollStates();
    for (let i = 0; i < 65; i++) {
      if (i === 2) {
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
