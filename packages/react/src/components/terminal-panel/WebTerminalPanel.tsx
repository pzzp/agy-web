import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ClearOutlined,
  CloseOutlined,
  CodeOutlined,
  PlusOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import '@xterm/xterm/css/xterm.css';
import { PlatformContext } from '../../context/PlatformContext';
import type { HostTerminalShell } from '../../context/PlatformContext';
import { useSettings } from '../../context/SettingsContext';
import {
  EMPTY_SESSION_TERMINAL_STATE,
  resolveTerminalSessionKey,
  workbenchUiStore,
} from '../../hooks/useWorkbenchUi';
import type { PersistedTerminalTab } from '../../hooks/useWorkbenchUi';
import { useI18n } from '../../i18n';
import styles from './web-terminal.module.scss';

export interface WebTerminalPanelProps {
  /** Active ACP session ID whose terminal state is displayed. */
  sessionId?: string | null;
  cwd: string | null;
  /** True while an active session exists but its CWD has not hydrated yet. */
  cwdPending?: boolean;
  height: number;
  visible?: boolean;
  onHeightChange: (nextHeight: number) => void;
  onClose: () => void;
}

const LIGHT_THEME = {
  background: '#f8fafc',
  foreground: '#1e293b',
  cursor: '#4f46e5',
  cursorAccent: '#f8fafc',
  selectionBackground: '#add6ff',
  selectionInactiveBackground: '#e2e8f0',
  selectionForeground: '#0f172a',
};

const DARK_THEME = {
  background: '#0f1117',
  foreground: '#e2e8f0',
  cursor: '#818cf8',
  cursorAccent: '#0f1117',
  selectionBackground: '#264f78',
  selectionInactiveBackground: '#3a3d41',
  selectionForeground: '#ffffff',
};

async function copyTextToClipboard(
  text: string,
  platformWrite?: (text: string) => Promise<void>,
): Promise<boolean> {
  if (!text) return false;
  if (platformWrite) {
    try {
      await platformWrite(text);
      return true;
    } catch {
      // Fall through to browser clipboard API / execCommand fallback
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document !== 'undefined') {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.left = '-9999px';
    el.style.top = '0';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    try {
      const ok = document.execCommand('copy');
      el.remove();
      return ok;
    } catch {
      el.remove();
    }
  }
  return false;
}

async function readTextFromClipboard(
  platformRead?: () => Promise<string>,
): Promise<string> {
  if (platformRead) {
    try {
      const txt = await platformRead();
      if (txt) return txt;
    } catch {
      // Fall through
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return '';
    }
  }
  return '';
}

type TerminalStatus = 'connecting' | 'connected' | 'exited' | 'closed' | 'error';

interface TerminalTab {
  id: string;
  title: string;
  cwd: string;
  shell?: string;
  resetSeq: number;
  reconnectSeq: number;
}

function makeTermId(): string {
  return `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function shellBaseName(shell?: string): string {
  if (!shell) return 'Shell';
  const parts = shell.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || 'Shell';
}

function makeTabTitle(shell: string | undefined, num: number): string {
  return `${shellBaseName(shell)} ${num}`;
}

function isAutoTabTitle(title: string): boolean {
  return /^(?:Shell|[a-z0-9._-]+)\s+\d+$/i.test(title.trim());
}

function nextTabNumber(tabs: readonly PersistedTerminalTab[]): number {
  let maxNum = tabs.length;
  for (const t of tabs) {
    const m = /\s(\d+)$/.exec(t.title.trim());
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return maxNum + 1;
}

function TerminalInstance({
  tab,
  active,
  panelVisible,
  panelHeight,
  onStatusChange,
  onExit,
  clearTrigger,
}: {
  tab: TerminalTab;
  active: boolean;
  panelVisible: boolean;
  panelHeight: number;
  onStatusChange: (status: TerminalStatus) => void;
  onExit: (code: number) => void;
  clearTrigger: number;
}) {
  const platform = useContext(PlatformContext);
  const { theme } = useSettings();
  const terminalFontSize = workbenchUiStore((s) => s.terminalFontSize);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const fontSizeRef = useRef(terminalFontSize);
  fontSizeRef.current = terminalFontSize;

  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<import('@xterm/xterm').Terminal | null>(null);
  const fitRef = useRef<import('@xterm/addon-fit').FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const statusCbRef = useRef(onStatusChange);
  statusCbRef.current = onStatusChange;
  const exitCbRef = useRef(onExit);
  exitCbRef.current = onExit;
  const lastResetSeqRef = useRef(tab.resetSeq);

  useEffect(() => {
    const webTerminal = platform?.webTerminal;
    const container = containerRef.current;
    if (!webTerminal || !container) return;

    let disposed = false;
    let exited = false;
    let resizeObserver: ResizeObserver | null = null;
    let dataSub: { dispose(): void } | null = null;
    let cursorMoveSub: { dispose(): void } | null = null;
    let renderSub: { dispose(): void } | null = null;
    let resizeSub: { dispose(): void } | null = null;
    let imeCleanup: (() => void) | null = null;
    let ws: WebSocket | null = null;

    const shouldReset = tab.resetSeq !== lastResetSeqRef.current;

    statusCbRef.current('connecting');

    void Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
    ]).then(([{ Terminal }, { FitAddon }]) => {
      if (disposed || !containerRef.current) return;
      lastResetSeqRef.current = tab.resetSeq;

      const isLight = themeRef.current === 'light';
      const term = new Terminal({
        cursorBlink: true,
        fontSize: fontSizeRef.current,
        lineHeight: 1.25,
        letterSpacing: 0,
        scrollback: 5000,
        macOptionIsMeta: true,
        fontFamily: "'JetBrains Mono Variable', 'JetBrains Mono', 'Fira Code', Consolas, monospace",
        theme: isLight ? LIGHT_THEME : DARK_THEME,
      });
      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(containerRef.current);

      // Keep xterm's hidden IME helper textarea pinned to the live terminal cursor
      // at all times (not only after `compositionupdate`), so CJK/IME candidate
      // popups anchor accurately at the cursor from the very first keystroke.
      let isComposing = false;
      let lastImeLeft = -1;
      let lastImeTop = -1;
      let lastImeHeight = -1;
      const syncImeCursorPosition = (force = false) => {
        if (disposed || (isComposing && !force)) return;
        const el = containerRef.current;
        const textarea = term.textarea;
        if (!el || !textarea || term.cols <= 0 || term.rows <= 0) return;
        const buf = term.buffer?.active;
        if (!buf) return;
        const visibleRow = buf.baseY + buf.cursorY - buf.viewportY;
        if (visibleRow < 0 || visibleRow >= term.rows) return;
        const screenEl = el.querySelector('.xterm-screen') as HTMLElement | null;
        const screenW = screenEl?.clientWidth || el.clientWidth;
        const screenH = screenEl?.clientHeight || el.clientHeight;
        if (!(screenW > 0) || !(screenH > 0)) return;
        const cellW = screenW / term.cols;
        const cellH = screenH / term.rows;
        if (!(cellW > 0) || !(cellH > 0)) return;
        const col = Math.min(Math.max(0, buf.cursorX), term.cols - 1);
        const left = Math.round(col * cellW);
        const top = Math.round(visibleRow * cellH);
        const heightPx = Math.max(1, Math.round(cellH));
        if (!force && left === lastImeLeft && top === lastImeTop && heightPx === lastImeHeight) {
          return;
        }
        lastImeLeft = left;
        lastImeTop = top;
        lastImeHeight = heightPx;
        textarea.style.left = `${left}px`;
        textarea.style.top = `${top}px`;
        textarea.style.width = '1px';
        textarea.style.height = `${heightPx}px`;
        textarea.style.lineHeight = `${heightPx}px`;
      };

      const helperTextarea = term.textarea;
      if (helperTextarea) {
        const onCompStart = () => {
          syncImeCursorPosition(true);
          isComposing = true;
        };
        const onCompEnd = () => {
          isComposing = false;
          window.setTimeout(() => syncImeCursorPosition(true), 0);
        };
        const onFocus = () => {
          syncImeCursorPosition(true);
        };
        helperTextarea.addEventListener('compositionstart', onCompStart, true);
        helperTextarea.addEventListener('compositionend', onCompEnd);
        helperTextarea.addEventListener('focus', onFocus);
        imeCleanup = () => {
          helperTextarea.removeEventListener('compositionstart', onCompStart, true);
          helperTextarea.removeEventListener('compositionend', onCompEnd);
          helperTextarea.removeEventListener('focus', onFocus);
        };
      }

      // VS Code-style keyboard copy/paste inside xterm:
      // - Ctrl+C / Cmd+C copies when text is selected (without sending SIGINT),
      //   or passes Ctrl+C through to the PTY when nothing is selected.
      // - Ctrl+Shift+C always copies selection without sending SIGINT.
      // - Ctrl+V / Cmd+V lets the browser's native paste event feed xterm
      //   (no clipboard permission prompt, full bracketed paste support).
      // - Ctrl+Shift+V reads clipboard explicitly and pastes via term.paste().
      let suppressCopyChord = false;
      term.attachCustomKeyEventHandler?.((ev: KeyboardEvent) => {
        const key = ev.key.toLowerCase();
        const mod = ev.ctrlKey || ev.metaKey;

        if (mod && !ev.altKey && key === 'c') {
          if (ev.type === 'keydown') {
            if (ev.shiftKey || term.hasSelection?.()) {
              const selected = term.getSelection?.() ?? '';
              ev.preventDefault();
              suppressCopyChord = true;
              if (selected) {
                void copyTextToClipboard(selected, platform?.clipboard?.writeText).finally(() => {
                  if (!disposed) term.focus();
                });
                term.clearSelection?.();
              }
              return false;
            }
            suppressCopyChord = false;
            return true;
          }
          if (suppressCopyChord) {
            if (ev.type === 'keyup') suppressCopyChord = false;
            return false;
          }
          return true;
        }

        if (mod && !ev.altKey && key === 'v') {
          if (ev.shiftKey) {
            if (ev.type === 'keydown') {
              ev.preventDefault();
              void readTextFromClipboard(platform?.clipboard?.readText).then((txt) => {
                if (!disposed && txt) {
                  term.paste?.(txt);
                }
              });
            }
            return false;
          }
          // Let browser native `paste` fire directly into xterm's paste listener
          // while preventing xterm from sending raw ^V (0x16) to the shell.
          return false;
        }

        return true;
      });

      try {
        if (containerRef.current.clientWidth > 0 && containerRef.current.clientHeight > 0) {
          fitAddon.fit();
          syncImeCursorPosition(true);
        }
      } catch {
        // Ignore if hidden on initial open
      }

      termRef.current = term;
      fitRef.current = fitAddon;

      cursorMoveSub = term.onCursorMove?.(() => syncImeCursorPosition()) ?? null;
      renderSub = term.onRender?.(() => syncImeCursorPosition()) ?? null;
      resizeSub = term.onResize?.(() => syncImeCursorPosition(true)) ?? null;

      const sendResize = () => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      };

      const url = webTerminal.getWsUrl(tab.cwd, {
        termId: tab.id,
        reset: shouldReset,
        ...(tab.shell ? { shell: tab.shell } : {}),
      });
      ws = new WebSocket(url);
      wsRef.current = ws;

      ws.addEventListener('open', () => {
        if (disposed) return;
        statusCbRef.current('connected');
        const el = containerRef.current;
        if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
        try {
          fitAddon.fit();
          sendResize();
          syncImeCursorPosition(true);
          term.focus();
        } catch {
          // ignore
        }
      });

      ws.addEventListener('message', (ev) => {
        if (disposed) return;
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; data?: string; code?: number };
          if (msg.type === 'output' && typeof msg.data === 'string') {
            term.write(msg.data);
          } else if (msg.type === 'exit') {
            exited = true;
            statusCbRef.current('exited');
            exitCbRef.current(msg.code ?? 0);
          }
        } catch {
          term.write(String(ev.data));
        }
      });

      ws.addEventListener('close', () => {
        if (!disposed && !exited) statusCbRef.current('closed');
      });

      ws.addEventListener('error', () => {
        if (!disposed && !exited) statusCbRef.current('error');
      });

      dataSub = term.onData((data) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data }));
        }
      });

      resizeObserver = new ResizeObserver(() => {
        if (disposed) return;
        const el = containerRef.current;
        if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
        try {
          fitAddon.fit();
          sendResize();
          syncImeCursorPosition(true);
        } catch {
          // ignore transient layout errors
        }
      });
      resizeObserver.observe(containerRef.current);
    });

    return () => {
      disposed = true;
      dataSub?.dispose();
      dataSub = null;
      cursorMoveSub?.dispose();
      cursorMoveSub = null;
      renderSub?.dispose();
      renderSub = null;
      resizeSub?.dispose();
      resizeSub = null;
      imeCleanup?.();
      imeCleanup = null;
      resizeObserver?.disconnect();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (termRef.current) {
        termRef.current.dispose();
        termRef.current = null;
      }
      fitRef.current = null;
    };
  }, [platform?.webTerminal, platform?.clipboard, tab.id, tab.cwd, tab.shell, tab.resetSeq, tab.reconnectSeq]);

  // Update theme and font size in-place without restarting the shell.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = theme === 'light' ? LIGHT_THEME : DARK_THEME;
    term.options.fontSize = terminalFontSize;
    const el = containerRef.current;
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) return;
    try {
      fitRef.current?.fit();
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    } catch {
      // ignore
    }
  }, [theme, terminalFontSize]);

  // Clear trigger from header button
  useEffect(() => {
    if (clearTrigger > 0) {
      termRef.current?.clear();
    }
  }, [clearTrigger]);

  // Re-fit and focus when this tab becomes active or panel re-opens.
  useEffect(() => {
    if (!active || !panelVisible) return;
    const timer = window.setTimeout(() => {
      const term = termRef.current;
      const fit = fitRef.current;
      const ws = wsRef.current;
      const el = containerRef.current;
      if (!term || !fit || !el || el.clientWidth === 0 || el.clientHeight === 0) return;
      try {
        fit.fit();
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
        term.focus();
      } catch {
        // ignore transient layout errors
      }
    }, 20);
    return () => window.clearTimeout(timer);
  }, [active, panelVisible, panelHeight]);

  return (
    <div
      ref={containerRef}
      className={styles.acpWebTerminalBody}
      style={{ display: active ? undefined : 'none' }}
    />
  );
}

export function WebTerminalPanel({
  sessionId,
  cwd,
  cwdPending = false,
  height,
  visible = true,
  onHeightChange,
  onClose,
}: WebTerminalPanelProps) {
  const { i18n } = useI18n();
  const isZh = i18n?.language?.startsWith('zh') ?? false;
  const platform = useContext(PlatformContext);
  const { theme } = useSettings();
  const savedShell = workbenchUiStore((s) => s.terminalShell);
  const setTerminalShell = workbenchUiStore((s) => s.setTerminalShell);
  const sessionTerminals = workbenchUiStore((s) => s.sessionTerminals);
  const mountedTerminalSessions = workbenchUiStore((s) => s.mountedTerminalSessions);
  const sessionKey = resolveTerminalSessionKey(sessionId);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const effectiveCwd = cwd || '';
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const [availableShells, setAvailableShells] = useState<HostTerminalShell[]>([]);
  const [defaultShell, setDefaultShell] = useState<string>('');

  // Discover available host shells once.
  useEffect(() => {
    const listShells = platform?.webTerminal?.listShells;
    if (!listShells) return;
    let cancelled = false;
    void listShells()
      .then((res) => {
        if (cancelled) return;
        const shells = Array.isArray(res?.shells) ? res.shells : [];
        setAvailableShells(shells);
        if (typeof res?.defaultShell === 'string') {
          setDefaultShell(res.defaultShell);
        }
      })
      .catch(() => {
        // Shell list is optional; server falls back to $SHELL
      });
    return () => {
      cancelled = true;
    };
  }, [platform?.webTerminal]);

  const effectiveShell = useMemo(() => {
    const trimmed = savedShell.trim();
    if (trimmed) {
      if (availableShells.length === 0 || availableShells.some((s) => s.path === trimmed)) {
        return trimmed;
      }
    }
    return defaultShell || undefined;
  }, [savedShell, availableShells, defaultShell]);

  const currentSessionState = sessionTerminals[sessionKey] ?? EMPTY_SESSION_TERMINAL_STATE;
  const tabs = currentSessionState.tabs;
  const activeTabId =
    currentSessionState.activeTabId && tabs.some((t) => t.id === currentSessionState.activeTabId)
      ? currentSessionState.activeTabId
      : (tabs[0]?.id ?? '');

  const [tabSeqs, setTabSeqs] = useState<Record<string, { resetSeq: number; reconnectSeq: number }>>({});
  const [statuses, setStatuses] = useState<Record<string, TerminalStatus>>({});
  const [clearCounters, setClearCounters] = useState<Record<string, number>>({});
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // Reset inline rename UI if user switches sessions while editing a tab title.
  useEffect(() => {
    setRenamingId(null);
  }, [sessionKey]);

  // Track which session key should auto-create a fresh first tab once visible & !cwdPending.
  // Armed ONLY on initial mount when open with 0 tabs, when toggling visible false -> true,
  // or when switching into a session whose panel is visible with 0 tabs — NEVER when closing
  // or exiting the last tab (prevents zombie tab resurrection).
  const prevVisibleRef = useRef(visible);
  const prevSessionKeyRef = useRef(sessionKey);
  const pendingAutoCreateForRef = useRef<string | null>(
    visible && tabs.length === 0 ? sessionKey : null,
  );

  // Ensure the active session is registered as mounted whenever its terminal is visible.
  useEffect(() => {
    if (visible) {
      workbenchUiStore.getState().ensureSessionTerminalMounted(sessionKey);
    }
  }, [visible, sessionKey]);

  // Spawn a fresh tab in the current session's CWD when opening a session's terminal
  // with no tabs (or once the active session's CWD finishes hydrating on reload).
  useEffect(() => {
    const justOpened = visible && !prevVisibleRef.current;
    const switchedSession = sessionKey !== prevSessionKeyRef.current;
    prevVisibleRef.current = visible;
    prevSessionKeyRef.current = sessionKey;

    if (!visible) {
      pendingAutoCreateForRef.current = null;
      return;
    }
    if ((justOpened || switchedSession) && tabs.length === 0) {
      pendingAutoCreateForRef.current = sessionKey;
    }
    if (pendingAutoCreateForRef.current === sessionKey && !cwdPending && tabs.length === 0) {
      pendingAutoCreateForRef.current = null;
      const fresh: PersistedTerminalTab = {
        id: makeTermId(),
        title: makeTabTitle(effectiveShell, 1),
        cwd: effectiveCwd,
        ...(effectiveShell ? { shell: effectiveShell } : {}),
      };
      workbenchUiStore.getState().setSessionTerminalTabs(sessionKey, [fresh], fresh.id, { open: true });
    }
  }, [visible, sessionKey, cwdPending, tabs.length, effectiveCwd, effectiveShell]);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activeStatus = (activeTab && statuses[activeTab.id]) || 'connecting';

  const handleAddTab = useCallback(() => {
    pendingAutoCreateForRef.current = null;
    const curTabs = workbenchUiStore.getState().sessionTerminals[sessionKey]?.tabs ?? [];
    const num = nextTabNumber(curTabs);
    const next: PersistedTerminalTab = {
      id: makeTermId(),
      title: makeTabTitle(effectiveShell, num),
      cwd: effectiveCwd,
      ...(effectiveShell ? { shell: effectiveShell } : {}),
    };
    workbenchUiStore
      .getState()
      .setSessionTerminalTabs(sessionKey, [...curTabs, next], next.id, { open: true });
  }, [sessionKey, effectiveCwd, effectiveShell]);

  const removeTabLocally = useCallback(
    (ownerKey: string, tabId: string) => {
      if (ownerKey === sessionKeyRef.current) {
        pendingAutoCreateForRef.current = null;
      }
      const ownerState = workbenchUiStore.getState().sessionTerminals[ownerKey];
      const prev = ownerState?.tabs ?? [];
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx < 0) return;
      const next = prev.filter((t) => t.id !== tabId);

      setStatuses((s) => {
        if (!(tabId in s)) return s;
        const copy = { ...s };
        delete copy[tabId];
        return copy;
      });
      setClearCounters((c) => {
        if (!(tabId in c)) return c;
        const copy = { ...c };
        delete copy[tabId];
        return copy;
      });
      setTabSeqs((seq) => {
        if (!(tabId in seq)) return seq;
        const copy = { ...seq };
        delete copy[tabId];
        return copy;
      });
      setRenamingId((cur) => (cur === tabId ? null : cur));

      if (next.length === 0) {
        workbenchUiStore.getState().setSessionTerminalTabs(ownerKey, [], null, { open: false });
        if (ownerKey === sessionKeyRef.current) {
          onClose();
        }
        return;
      }
      const nextActive =
        tabId === ownerState?.activeTabId
          ? (next[Math.min(Math.max(0, idx), next.length - 1)]?.id ?? next[0].id)
          : ownerState?.activeTabId ?? next[0].id;
      workbenchUiStore.getState().setSessionTerminalTabs(ownerKey, next, nextActive);
    },
    [onClose],
  );

  const handleCloseTab = useCallback(
    (tabId: string) => {
      void platform?.webTerminal?.killSession?.(tabId).catch(() => {});
      removeTabLocally(sessionKey, tabId);
    },
    [platform?.webTerminal, removeTabLocally, sessionKey],
  );

  // Automatically close a terminal tab when its shell process exits; if it was
  // the last tab of its owning session, close that session's terminal panel as well.
  const handleTabExit = useCallback(
    (ownerKey: string, tabId: string) => {
      removeTabLocally(ownerKey, tabId);
    },
    [removeTabLocally],
  );

  const handleReconnectActive = useCallback(() => {
    if (!activeTab) return;
    setTabSeqs((prev) => {
      const cur = prev[activeTab.id] ?? { resetSeq: 0, reconnectSeq: 0 };
      return {
        ...prev,
        [activeTab.id]: { ...cur, reconnectSeq: cur.reconnectSeq + 1 },
      };
    });
  }, [activeTab]);

  const handleRestartActive = useCallback(() => {
    if (!activeTab) return;
    const curTabs = workbenchUiStore.getState().sessionTerminals[sessionKey]?.tabs ?? [];
    const nextTabs = curTabs.map((t) => {
      if (t.id !== activeTab.id) return t;
      const nextShell = effectiveShell ?? t.shell;
      const numMatch = /\s(\d+)$/.exec(t.title.trim());
      const nextTitle =
        nextShell && isAutoTabTitle(t.title) && numMatch
          ? makeTabTitle(nextShell, Number(numMatch[1]))
          : t.title;
      return {
        ...t,
        title: nextTitle,
        ...(nextShell ? { shell: nextShell } : {}),
      };
    });
    workbenchUiStore.getState().setSessionTerminalTabs(sessionKey, nextTabs, activeTab.id);
    setTabSeqs((prev) => {
      const cur = prev[activeTab.id] ?? { resetSeq: 0, reconnectSeq: 0 };
      return {
        ...prev,
        [activeTab.id]: { ...cur, resetSeq: cur.resetSeq + 1 },
      };
    });
  }, [activeTab, effectiveShell, sessionKey]);

  const handleShellChange = useCallback(
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      setTerminalShell(e.target.value);
    },
    [setTerminalShell],
  );

  const handleResizePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      resizeCleanupRef.current?.();
      const startY = e.clientY;
      const startHeight = height;

      const onMove = (ev: PointerEvent) => {
        const delta = startY - ev.clientY;
        const clamped = Math.max(140, Math.min(560, startHeight + delta));
        onHeightChange(clamped);
      };
      const cleanup = () => {
        resizeCleanupRef.current = null;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', cleanup);
        document.removeEventListener('pointercancel', cleanup);
      };
      resizeCleanupRef.current = cleanup;
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', cleanup);
      document.addEventListener('pointercancel', cleanup);
    },
    [height, onHeightChange],
  );

  const commitRename = () => {
    if (!renamingId) return;
    const trimmed = renameDraft.trim();
    if (trimmed) {
      const curTabs = workbenchUiStore.getState().sessionTerminals[sessionKey]?.tabs ?? [];
      const nextTabs = curTabs.map((t) => (t.id === renamingId ? { ...t, title: trimmed } : t));
      workbenchUiStore.getState().setSessionTerminalTabs(sessionKey, nextTabs);
    }
    setRenamingId(null);
  };

  // Render live TerminalInstances for every session visited/mounted in this
  // browser tab so switching between sessions preserves scrollback, cursor,
  // and running processes instantaneously without reconnecting PTYs.
  const mountedInstances = useMemo(() => {
    const keys = mountedTerminalSessions.includes(sessionKey)
      ? mountedTerminalSessions
      : visible
        ? [...mountedTerminalSessions, sessionKey]
        : mountedTerminalSessions;
    const seen = new Set<string>();
    const list: Array<{ ownerKey: string; tab: TerminalTab }> = [];
    for (const key of keys) {
      const entry = sessionTerminals[key];
      if (!entry) continue;
      for (const t of entry.tabs) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        const seqs = tabSeqs[t.id];
        list.push({
          ownerKey: key,
          tab: {
            id: t.id,
            title: t.title,
            // Never rewrite an inactive session's tab `cwd` with the active session's
            // `effectiveCwd`, which would force background PTYs to reconnect on switch.
            cwd: t.cwd || (key === sessionKey ? effectiveCwd : ''),
            ...(t.shell ? { shell: t.shell } : {}),
            resetSeq: seqs?.resetSeq ?? 0,
            reconnectSeq: seqs?.reconnectSeq ?? 0,
          },
        });
      }
    }
    return list;
  }, [mountedTerminalSessions, sessionKey, visible, sessionTerminals, tabSeqs, effectiveCwd]);

  return (
    <div
      className={`${styles.acpWebTerminal}${theme === 'light' ? ` ${styles.acpWebTerminalLight}` : ''}`}
      style={{ height, display: visible ? undefined : 'none' }}
    >
      <div
        className={styles.acpWebTerminalResizer}
        onPointerDown={handleResizePointerDown}
        role="separator"
        aria-orientation="horizontal"
        aria-label={isZh ? '调整终端高度' : 'Resize terminal'}
      />
      <div className={styles.acpWebTerminalHeader}>
        <div className={styles.acpWebTerminalHeaderLeft}>
          <CodeOutlined className={styles.acpWebTerminalIcon} />
          <div className={styles.acpWebTerminalTabs} role="tablist">
            {tabs.map((tab) => {
              const isAct = tab.id === activeTab?.id;
              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={isAct}
                  className={`${styles.acpWebTerminalTab}${isAct ? ` ${styles.acpWebTerminalTabActive}` : ''}`}
                  onClick={() => workbenchUiStore.getState().setSessionActiveTerminalTabId(sessionKey, tab.id)}
                  onDoubleClick={() => {
                    setRenamingId(tab.id);
                    setRenameDraft(tab.title);
                  }}
                  title={`${tab.title}${tab.shell ? ` (${tab.shell})` : ''} — ${tab.cwd}`}
                >
                  {renamingId === tab.id ? (
                    <input
                      type="text"
                      className={styles.acpWebTerminalTabInput}
                      value={renameDraft}
                      autoFocus
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') commitRename();
                        if (e.key === 'Escape') setRenamingId(null);
                      }}
                    />
                  ) : (
                    <span className={styles.acpWebTerminalTabTitle}>{tab.title}</span>
                  )}
                  <button
                    type="button"
                    className={styles.acpWebTerminalTabClose}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCloseTab(tab.id);
                    }}
                    title={isZh ? '关闭并终止此终端' : 'Kill terminal tab'}
                    aria-label={isZh ? '关闭终端标签' : 'Close terminal tab'}
                  >
                    <CloseOutlined />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className={styles.acpWebTerminalBtn}
              onClick={handleAddTab}
              title={
                isZh
                  ? `在当前会话目录 (${effectiveCwd}) 新建终端`
                  : `New terminal in ${effectiveCwd}`
              }
              aria-label={isZh ? '新建终端标签' : 'New terminal tab'}
            >
              <PlusOutlined />
            </button>
          </div>
          {activeTab && (
            <span className={styles.acpWebTerminalCwd} title={activeTab.cwd}>
              {activeTab.cwd}
            </span>
          )}
          {activeStatus === 'closed' || activeStatus === 'error' ? (
            <button
              type="button"
              className={`${styles.acpWebTerminalStatus} ${styles.acpWebTerminalStatusClosed} ${styles.acpWebTerminalStatusBtn}`}
              onClick={handleReconnectActive}
              title={isZh ? '点击重连终端（保留原 Shell 会话）' : 'Click to reconnect without restarting shell'}
            >
              {isZh ? '已断开 · 重连' : 'Disconnected · Reconnect'}
            </button>
          ) : (
            <span
              className={`${styles.acpWebTerminalStatus}${
                activeStatus === 'connected' ? ` ${styles.acpWebTerminalStatusConnected}` : ''
              }`}
            >
              {activeStatus === 'connected'
                ? isZh ? '已连接' : 'Connected'
                : isZh ? '连接中…' : 'Connecting…'}
            </span>
          )}
        </div>
        <div className={styles.acpWebTerminalActions}>
          {availableShells.length > 0 && (
            <select
              className={styles.acpWebTerminalShellSelect}
              value={effectiveShell ?? ''}
              onChange={handleShellChange}
              aria-label={isZh ? '选择终端 Shell' : 'Select terminal shell'}
              title={
                isZh
                  ? `默认 Shell（新开或重启终端时生效）：${effectiveShell || defaultShell}`
                  : `Default shell for new/restarted terminals: ${effectiveShell || defaultShell}`
              }
            >
              {availableShells.map((sh) => (
                <option key={sh.path} value={sh.path}>
                  {sh.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className={styles.acpWebTerminalBtn}
            onClick={() => {
              if (!activeTab) return;
              setClearCounters((prev) => ({ ...prev, [activeTab.id]: (prev[activeTab.id] ?? 0) + 1 }));
            }}
            title={isZh ? '清屏' : 'Clear'}
          >
            <ClearOutlined />
          </button>
          <button
            type="button"
            className={styles.acpWebTerminalBtn}
            onClick={handleRestartActive}
            title={isZh ? '重启当前终端' : 'Restart shell'}
          >
            <ReloadOutlined />
          </button>
          <button
            type="button"
            className={styles.acpWebTerminalBtn}
            onClick={onClose}
            title={isZh ? '隐藏终端面板（保持进程存活，Ctrl+` 恢复）' : 'Hide terminal (keeps shell alive, Ctrl+`)'}
          >
            <CloseOutlined />
          </button>
        </div>
      </div>
      <div className={styles.acpWebTerminalBodyWrap}>
        {mountedInstances.map(({ ownerKey, tab }) => (
          <TerminalInstance
            key={tab.id}
            tab={tab}
            active={visible && ownerKey === sessionKey && tab.id === activeTab?.id}
            panelVisible={visible && ownerKey === sessionKey}
            panelHeight={height}
            clearTrigger={clearCounters[tab.id] ?? 0}
            onExit={() => handleTabExit(ownerKey, tab.id)}
            onStatusChange={(nextStatus) => {
              setStatuses((prev) => (prev[tab.id] === nextStatus ? prev : { ...prev, [tab.id]: nextStatus }));
            }}
          />
        ))}
      </div>
    </div>
  );
}
