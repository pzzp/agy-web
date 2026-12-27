import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlatformContext } from '../../context/PlatformContext';
import type { HostTerminalShellsResult, Platform } from '../../context/PlatformContext';
import { SettingsContext } from '../../context/SettingsContext';
import { workbenchUiStore } from '../../hooks/useWorkbenchUi';
import { WebTerminalPanel } from './WebTerminalPanel';

const xtermHarness = vi.hoisted(() => {
  const fitSpy = vi.fn();
  const writeSpy = vi.fn();
  const writelnSpy = vi.fn();
  const focusSpy = vi.fn();
  const disposeSpy = vi.fn();
  const pasteSpy = vi.fn();
  const clearSelectionSpy = vi.fn();
  let resizeCallback: (() => void) | null = null;
  let lastTerm: FakeTerminal | null = null;
  const recordTerm = (inst: FakeTerminal) => {
    lastTerm = inst;
  };

  class FakeTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    selectionText = '';
    textarea: HTMLTextAreaElement | null = null;
    screenEl: HTMLDivElement | null = null;
    buffer = {
      active: {
        baseY: 0,
        viewportY: 0,
        cursorX: 0,
        cursorY: 0,
      },
    };
    customKeyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
    cursorMoveHandlers: Array<() => void> = [];
    renderHandlers: Array<() => void> = [];
    resizeHandlers: Array<() => void> = [];

    constructor() {
      recordTerm(this);
    }

    loadAddon() {}
    open(container: HTMLElement) {
      const screen = document.createElement('div');
      screen.className = 'xterm-screen';
      Object.defineProperty(screen, 'clientWidth', { configurable: true, value: 800 });
      Object.defineProperty(screen, 'clientHeight', { configurable: true, value: 480 });
      const ta = document.createElement('textarea');
      ta.className = 'xterm-helper-textarea';
      screen.appendChild(ta);
      container.appendChild(screen);
      this.screenEl = screen;
      this.textarea = ta;
    }
    write = writeSpy;
    writeln = writelnSpy;
    focus = focusSpy;
    paste = pasteSpy;
    hasSelection() {
      return this.selectionText.length > 0;
    }
    getSelection() {
      return this.selectionText;
    }
    clearSelection = () => {
      this.selectionText = '';
      clearSelectionSpy();
    };
    attachCustomKeyEventHandler(fn: (ev: KeyboardEvent) => boolean) {
      this.customKeyHandler = fn;
    }
    onCursorMove(cb: () => void) {
      this.cursorMoveHandlers.push(cb);
      return { dispose: () => {} };
    }
    onRender(cb: () => void) {
      this.renderHandlers.push(cb);
      return { dispose: () => {} };
    }
    onResize(cb: () => void) {
      this.resizeHandlers.push(cb);
      return { dispose: () => {} };
    }
    emitCursorMove() {
      for (const cb of this.cursorMoveHandlers) cb();
    }
    clear() {}
    dispose = disposeSpy;
    onData() {
      return { dispose: () => {} };
    }
  }

  class FakeFitAddon {
    fit = fitSpy;
  }

  return {
    fitSpy,
    writeSpy,
    writelnSpy,
    focusSpy,
    disposeSpy,
    pasteSpy,
    clearSelectionSpy,
    getLastTerm() {
      return lastTerm;
    },
    setResizeCallback(cb: (() => void) | null) {
      resizeCallback = cb;
    },
    triggerResize() {
      resizeCallback?.();
    },
    FakeTerminal,
    FakeFitAddon,
  };
});

vi.mock('@xterm/xterm', () => ({ Terminal: xtermHarness.FakeTerminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: xtermHarness.FakeFitAddon }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  url: string;
  sent: string[] = [];
  listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: unknown) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  emit(type: string, ev: unknown = {}) {
    for (const cb of this.listeners.get(type) ?? []) cb(ev);
  }
}

describe('WebTerminalPanel CWD, shell selection, auto-close on exit & resize guard', () => {
  beforeEach(() => {
    window.sessionStorage.removeItem('acp:terminal-tabs');
    if (typeof window.localStorage?.removeItem === 'function') {
      window.localStorage.removeItem('acp:ui:term-shell');
      window.localStorage.removeItem('acp:session-terminals:v1');
    }
    document.cookie = 'acp_term_shell=; max-age=0; path=/';
    workbenchUiStore.setState({
      terminalOpen: false,
      terminalMounted: false,
      terminalTabs: [],
      activeTerminalTabId: null,
      sessionTerminals: {},
      mountedTerminalSessions: [],
      terminalShell: '',
    });
    FakeWebSocket.instances = [];
    xtermHarness.fitSpy.mockClear();
    xtermHarness.writelnSpy.mockClear();
    xtermHarness.disposeSpy.mockClear();
    xtermHarness.pasteSpy.mockClear();
    xtermHarness.clearSelectionSpy.mockClear();
    xtermHarness.setResizeCallback(null);

    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          xtermHarness.setResizeCallback(cb);
        }
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makePlatform(
    getWsUrl: NonNullable<Platform['webTerminal']>['getWsUrl'],
    listShells?: () => Promise<HostTerminalShellsResult>,
  ): Platform {
    return {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      webTerminal: { getWsUrl, ...(listShells ? { listShells } : {}) },
    };
  }

  it('auto-closes the tab and closes the terminal panel when the last shell process exits', async () => {
    const getWsUrl = vi.fn(
      (cwd: string, opts?: { termId?: string; reset?: boolean; shell?: string }) =>
        `ws://localhost/term?cwd=${cwd}&termId=${opts?.termId}&reset=${opts?.reset ? 1 : 0}`,
    );
    const onClose = vi.fn();

    render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={makePlatform(getWsUrl)}>
          <WebTerminalPanel cwd="/ws/project-a" height={240} visible onHeightChange={() => {}} onClose={onClose} />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
    });
    expect(getWsUrl).toHaveBeenCalledWith('/ws/project-a', expect.any(Object));

    const ws1 = FakeWebSocket.instances[0];
    act(() => {
      ws1.emit('open');
    });
    expect(screen.getByText(/Connected|已连接/)).toBeTruthy();

    // Shell process exits -> tab is removed automatically and panel onClose fires (no zombie tab recreated)
    act(() => {
      ws1.emit('message', { data: JSON.stringify({ type: 'exit', code: 0 }) });
      ws1.emit('close');
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(FakeWebSocket.instances.length).toBe(1);
  });

  it('opens new tabs in the active session CWD with persisted selected shell and keeps remaining tabs on single-tab exit', async () => {
    const getWsUrl = vi.fn(
      (cwd: string, opts?: { termId?: string; reset?: boolean; shell?: string }) =>
        `ws://localhost/term?cwd=${cwd}&shell=${opts?.shell ?? ''}&termId=${opts?.termId}`,
    );
    const listShells = vi.fn(async (): Promise<HostTerminalShellsResult> => ({
      defaultShell: '/usr/bin/bash',
      shells: [
        { path: '/usr/bin/bash', name: 'bash' },
        { path: '/usr/bin/zsh', name: 'zsh' },
      ],
    }));
    const onClose = vi.fn();
    const platform = makePlatform(getWsUrl, listShells);

    const { rerender } = render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel cwd="/ws/session-1" height={240} visible onHeightChange={() => {}} onClose={onClose} />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
    });
    const shellSelect = await screen.findByRole('combobox', { name: /Select terminal shell|选择终端 Shell/ });
    fireEvent.change(shellSelect, { target: { value: '/usr/bin/zsh' } });
    expect(workbenchUiStore.getState().terminalShell).toBe('/usr/bin/zsh');
    expect(document.cookie).toContain('acp_term_shell=%2Fusr%2Fbin%2Fzsh');

    // Switch to another session with a different CWD and open a new terminal tab
    rerender(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel cwd="/ws/session-2" height={240} visible onHeightChange={() => {}} onClose={onClose} />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /New terminal tab|新建终端标签/ }));
    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(2);
    });
    expect(getWsUrl).toHaveBeenLastCalledWith(
      '/ws/session-2',
      expect.objectContaining({ shell: '/usr/bin/zsh' }),
    );
    expect(screen.getAllByRole('tab')).toHaveLength(2);

    // Exiting the second tab closes only that tab, keeping the first tab and panel open
    act(() => {
      FakeWebSocket.instances[1].emit('message', { data: JSON.stringify({ type: 'exit', code: 0 }) });
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
  });

  it('waits for session CWD hydration when cwdPending is true before spawning initial tab', async () => {
    const getWsUrl = vi.fn(() => 'ws://localhost/term');
    const platform = makePlatform(getWsUrl);

    const { rerender } = render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel cwd={null} cwdPending height={240} visible onHeightChange={() => {}} onClose={() => {}} />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    expect(screen.queryAllByRole('tab')).toHaveLength(0);
    expect(getWsUrl).not.toHaveBeenCalled();

    rerender(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel cwd="/ws/hydrated" cwdPending={false} height={240} visible onHeightChange={() => {}} onClose={() => {}} />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
    });
    expect(getWsUrl).toHaveBeenCalledWith('/ws/hydrated', expect.any(Object));
  });

  it('skips fit() and SIGWINCH resize when ResizeObserver fires while container is 0x0 (P2-2)', async () => {
    const getWsUrl = vi.fn(() => 'ws://localhost/term');

    render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={makePlatform(getWsUrl)}>
          <WebTerminalPanel cwd="/ws" height={240} visible onHeightChange={() => {}} onClose={() => {}} />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
    });

    const ws = FakeWebSocket.instances[0];
    xtermHarness.fitSpy.mockClear();
    ws.sent.length = 0;

    // jsdom clientWidth/clientHeight default to 0 (simulating display: none hidden parent)
    act(() => {
      xtermHarness.triggerResize();
    });

    expect(xtermHarness.fitSpy).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
  });

  it('binds tabs and open state per session, keeps inactive sessions alive on switch, and isolates background exits', async () => {
    const getWsUrl = vi.fn(
      (cwd: string, opts?: { termId?: string; reset?: boolean; shell?: string }) =>
        `ws://localhost/term?cwd=${cwd}&termId=${opts?.termId}`,
    );
    const platform = makePlatform(getWsUrl);
    const onClose = vi.fn();

    const { rerender } = render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel
            sessionId="sess-a"
            cwd="/ws/a"
            height={240}
            visible
            onHeightChange={() => {}}
            onClose={onClose}
          />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
    });
    expect(getWsUrl).toHaveBeenLastCalledWith('/ws/a', expect.any(Object));
    expect(screen.getAllByRole('tab')).toHaveLength(1);

    // Switch to sess-b (visible -> spawns sess-b's own tab in /ws/b without closing sess-a's PTY)
    rerender(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel
            sessionId="sess-b"
            cwd="/ws/b"
            height={240}
            visible
            onHeightChange={() => {}}
            onClose={onClose}
          />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(2);
    });
    expect(getWsUrl).toHaveBeenLastCalledWith('/ws/b', expect.any(Object));
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(FakeWebSocket.instances[0].readyState).toBe(FakeWebSocket.OPEN);

    // Switch back to sess-a -> reuses existing live PTY without creating a 3rd WebSocket
    rerender(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel
            sessionId="sess-a"
            cwd="/ws/a"
            height={240}
            visible
            onHeightChange={() => {}}
            onClose={onClose}
          />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(workbenchUiStore.getState().sessionTerminals['sess-a']?.tabs).toHaveLength(1);
    expect(workbenchUiStore.getState().sessionTerminals['sess-b']?.tabs).toHaveLength(1);

    // Background sess-b exits while viewing sess-a -> only sess-b closes, sess-a stays open!
    act(() => {
      FakeWebSocket.instances[1].emit('message', { data: JSON.stringify({ type: 'exit', code: 0 }) });
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(workbenchUiStore.getState().sessionTerminals['sess-b']).toBeUndefined();
    expect(workbenchUiStore.getState().sessionTerminals['sess-a']?.open).toBe(true);
    expect(screen.getAllByRole('tab')).toHaveLength(1);
  });

  it('transfers live terminal instance seamlessly across draft-to-real session migration', async () => {
    const getWsUrl = vi.fn(
      (cwd: string, opts?: { termId?: string }) => `ws://localhost/term?cwd=${cwd}&termId=${opts?.termId}`,
    );
    const platform = makePlatform(getWsUrl);

    const { rerender } = render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel
            sessionId="draft:tmp-1"
            cwd="/ws/new"
            height={240}
            visible
            onHeightChange={() => {}}
            onClose={() => {}}
          />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
    });
    const originalTabId = workbenchUiStore.getState().sessionTerminals['draft:tmp-1']?.tabs[0]?.id;
    expect(originalTabId).toBeTruthy();

    act(() => {
      workbenchUiStore.getState().migrateSessionTerminal('draft:tmp-1', 'real-sess-1');
    });

    rerender(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel
            sessionId="real-sess-1"
            cwd="/ws/new"
            height={240}
            visible
            onHeightChange={() => {}}
            onClose={() => {}}
          />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    // Same WebSocket stays open with zero reconnect/dispose!
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(xtermHarness.disposeSpy).not.toHaveBeenCalled();
    expect(workbenchUiStore.getState().sessionTerminals['draft:tmp-1']).toBeUndefined();
    expect(workbenchUiStore.getState().sessionTerminals['real-sess-1']?.tabs[0]?.id).toBe(originalTabId);
  });

  it('supports VS Code-style Ctrl+C copy with selection, Ctrl+C SIGINT without selection, Ctrl+V/Ctrl+Shift+V paste, and live IME cursor sync', async () => {
    const writeText = vi.fn(async () => {});
    const readText = vi.fn(async () => 'pasted-cmd');
    const getWsUrl = vi.fn(() => 'ws://localhost/term');
    const platform: Platform = {
      ...makePlatform(getWsUrl),
      clipboard: { writeText, readText },
    };

    render(
      <SettingsContext.Provider value={{ theme: 'dark', setTheme: () => {} }}>
        <PlatformContext.Provider value={platform}>
          <WebTerminalPanel
            sessionId="sess-ux"
            cwd="/ws/ux"
            height={240}
            visible
            onHeightChange={() => {}}
            onClose={() => {}}
          />
        </PlatformContext.Provider>
      </SettingsContext.Provider>,
    );

    await waitFor(() => {
      expect(FakeWebSocket.instances.length).toBe(1);
    });

    const term = xtermHarness.getLastTerm()!;
    expect(term.customKeyHandler).toBeTruthy();

    // 1. Ctrl+C WITHOUT selection -> returns true so xterm sends SIGINT ^C
    const sigintEv = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
    expect(term.customKeyHandler!(sigintEv)).toBe(true);
    expect(writeText).not.toHaveBeenCalled();

    // 2. Ctrl+C WITH selection -> copies selected text, clears selection, blocks SIGINT
    term.selectionText = 'hello world';
    const copyEv = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true });
    expect(term.customKeyHandler!(copyEv)).toBe(false);
    expect(copyEv.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('hello world');
    });
    expect(xtermHarness.clearSelectionSpy).toHaveBeenCalledTimes(1);

    // 3. Ctrl+V -> returns false without preventDefault so native browser paste feeds xterm
    const pasteEv = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true });
    expect(term.customKeyHandler!(pasteEv)).toBe(false);
    expect(pasteEv.defaultPrevented).toBe(false);

    // 4. Ctrl+Shift+V -> reads clipboard and calls term.paste()
    const shiftPasteEv = new KeyboardEvent('keydown', {
      key: 'V',
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });
    expect(term.customKeyHandler!(shiftPasteEv)).toBe(false);
    expect(shiftPasteEv.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(xtermHarness.pasteSpy).toHaveBeenCalledWith('pasted-cmd');
    });

    // 5. IME helper textarea tracks live cursor coordinates (800/80 = 10px/col, 480/24 = 20px/row)
    term.buffer.active.cursorX = 12;
    term.buffer.active.cursorY = 5;
    term.emitCursorMove();
    expect(term.textarea?.style.left).toBe('120px');
    expect(term.textarea?.style.top).toBe('100px');
    expect(term.textarea?.style.height).toBe('20px');

    // Composition start re-syncs immediately before IME popup anchors
    term.buffer.active.cursorX = 20;
    term.buffer.active.cursorY = 7;
    fireEvent(term.textarea!, new Event('compositionstart'));
    expect(term.textarea?.style.left).toBe('200px');
    expect(term.textarea?.style.top).toBe('140px');
  });
});
