import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acpStore, sessionStore } from '@acp-components/core';
import type { AcpClient, ConnectionStatus } from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import { SessionList } from './SessionList';
import { sessionActivityStore } from '../../hooks/useSessionActivity';
import { sessionUnreadStore } from '../../hooks/useSessionUnread';
import { __resetSessionPrefsForTests } from '../../hooks/useSessionPrefs';

const platformRef = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../../context/PlatformContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../context/PlatformContext')>();
  return { ...actual, usePlatform: () => platformRef.current };
});

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

const CWD = '/workspace';
beforeEach(() => {
  platformRef.current = {};
  vi.stubGlobal('localStorage', createMemoryStorage());
  document.cookie = 'acp_session_group=; Path=/; Max-Age=0';
  acpStore.setState({ agents: new Map(), workspaces: new Map(), activeSessionId: null, pendingAuth: null });
  sessionStore.setState({ sessions: new Map() });
  sessionActivityStore.setState({ bySession: {} });
  __resetSessionPrefsForTests();
  acpStore.getState().addWorkspace(CWD);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function addAgent(id: string, status: ConnectionStatus = 'connected') {
  acpStore.getState().addAgent({ id, name: id, status, agentInfo: null, capabilities: null, authMethods: [] });
}

function renderList(clients: Record<string, AcpClient> = {}) {
  return render(<AcpContext.Provider value={{ getClient: (id) => clients[id] ?? null,
    agents: [], addAgent: async () => {}, removeAgent: async () => {}, builtinAgentIds: new Set(), isReady: true }}>
    <SessionList />
  </AcpContext.Provider>);
}

describe('session list pagination', () => {
  it('hides load more for an empty workspace even with a stored cursor', () => {
    addAgent('a');
    acpStore.getState().appendSessions([], 'a', CWD, 'stale');
    renderList();
    expect(screen.getByText('sessionList.workspaceEmpty')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'sessionList.loadMore' })).toBeNull();
  });

  it.each(['disconnected', 'missing'] as const)('ignores a cursor owned by a %s agent', (status) => {
    addAgent('active');
    acpStore.getState().addSession({ id: 's', title: 'Existing', cwd: CWD, agentId: 'active', loaded: false });
    if (status === 'disconnected') addAgent('old', 'disconnected');
    acpStore.getState().appendSessions([], 'old', CWD, 'stale');
    renderList();
    expect(screen.queryByRole('button', { name: 'sessionList.loadMore' })).toBeNull();
  });

  it('loads the next page with an empty cursor and hides the button at the end', async () => {
    addAgent('a');
    acpStore.getState().appendSessions([{ sessionId: 'first', title: 'First', cwd: CWD }], 'a', CWD, '');
    const listSessions = vi.fn().mockResolvedValue({ sessions: [{ sessionId: 'second', title: 'Second', cwd: CWD }] });
    renderList({ a: { listSessions } as unknown as AcpClient });
    fireEvent.click(screen.getByRole('button', { name: 'sessionList.loadMore' }));
    await waitFor(() => expect(screen.getByText('Second')).toBeDefined());
    expect(listSessions).toHaveBeenCalledWith('', CWD);
    expect(screen.getByText('First')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'sessionList.loadMore' })).toBeNull();
  });

  it('hides the button immediately when the final session or its agent is removed', () => {
    addAgent('a');
    acpStore.getState().appendSessions([{ sessionId: 's', title: 'Session', cwd: CWD }], 'a', CWD, 'next');
    renderList();
    expect(screen.getByRole('button', { name: 'sessionList.loadMore' })).toBeDefined();
    act(() => acpStore.getState().removeSession('s'));
    expect(screen.queryByRole('button', { name: 'sessionList.loadMore' })).toBeNull();
    act(() => acpStore.getState().removeAgent('a'));
    expect(acpStore.getState().workspaces.get(CWD)!.sessionListCursors.size).toBe(0);
  });

  it('waits for all agent requests, allows retry, and does not duplicate an in-flight load', async () => {
    addAgent('a'); addAgent('b');
    acpStore.getState().appendSessions([{ sessionId: 'a1', title: 'A', cwd: CWD }], 'a', CWD, 'next-a');
    acpStore.getState().appendSessions([{ sessionId: 'b1', title: 'B', cwd: CWD }], 'b', CWD, 'next-b');
    let finish!: (value: { sessions: [] }) => void;
    const a = vi.fn().mockRejectedValueOnce(new Error('failed')).mockResolvedValue({ sessions: [] });
    const b = vi.fn(() => new Promise<{ sessions: [] }>((resolve) => { finish = resolve; }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderList({ a: { listSessions: a } as unknown as AcpClient, b: { listSessions: b } as unknown as AcpClient });
      const button = screen.getByRole('button', { name: 'sessionList.loadMore' });
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(b).toHaveBeenCalledOnce());
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(a).toHaveBeenCalledOnce();
      await act(async () => { finish({ sessions: [] }); });
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(button);
      await waitFor(() => expect(a).toHaveBeenCalledTimes(2));
      expect(b).toHaveBeenCalledOnce();
      await waitFor(() => expect(screen.queryByRole('button', { name: 'sessionList.loadMore' })).toBeNull());
    } finally { error.mockRestore(); }
  });

  it('marks a session as running when it has active background tasks or subagents', () => {
    addAgent('a');
    acpStore.getState().addSession({ id: 's-bg', title: 'Background Job', cwd: CWD, agentId: 'a', loaded: true });
    sessionStore.getState().ensureSession('s-bg');
    renderList();

    // Initially idle — no running tooltip
    expect(screen.queryByTitle(/sessionList\.statusRunning/)).toBeNull();

    // Active background task triggers running status
    act(() => {
      sessionActivityStore.getState().setSessionActivity('s-bg', {
        runningTasks: 1,
        runningSubagents: 0,
        activePrompt: false,
      });
    });
    expect(screen.getByTitle(/sessionList\.statusRunning.*1 task/)).toBeDefined();

    // Clearing task and adding running subagent keeps running status active
    act(() => {
      sessionActivityStore.getState().setSessionActivity('s-bg', {
        runningTasks: 0,
        runningSubagents: 2,
        activePrompt: false,
      });
    });
    expect(screen.getByTitle(/sessionList\.statusRunning.*2 subagent/)).toBeDefined();
  });

  it('applies 5-item workspace watermark while auto-revealing unread and approval-pending sessions', () => {
    addAgent('a');
    sessionUnreadStore.getState().clearAll();
    const base = Date.UTC(2026, 0, 10, 12, 0, 0);
    for (let i = 1; i <= 7; i++) {
      acpStore.getState().addSession({
        id: `s-${i}`,
        title: `Session ${i}`,
        cwd: CWD,
        agentId: 'a',
        loaded: true,
        updatedAt: new Date(base - i * 60_000).toISOString(),
      });
    }
    // Session 7 is past watermark 5, mark it unread & give Session 6 a pending approval
    sessionUnreadStore.getState().markUnread('s-7');
    sessionActivityStore.getState().setSessionActivity('s-6', {
      runningTasks: 0,
      runningSubagents: 0,
      activePrompt: false,
      pendingPermission: true,
    });

    renderList();
    expect(screen.getByText('Session 1')).toBeDefined();
    expect(screen.getByText('Session 5')).toBeDefined();
    // Auto-revealed past watermark:
    expect(screen.getByText('Session 6')).toBeDefined();
    expect(screen.getByText('Session 7')).toBeDefined();
    expect(screen.getByText('Approval')).toBeDefined();
  });

  it('toggles collapse-all and expand-all across all workspaces, persists state, and auto-reveals on search', () => {
    const CWD2 = '/workspace-2';
    acpStore.getState().addWorkspace(CWD2);
    addAgent('a');
    acpStore.getState().addSession({ id: 's-w1', title: 'Alpha Task', cwd: CWD, agentId: 'a', loaded: true });
    acpStore.getState().addSession({ id: 's-w2', title: 'Beta Task', cwd: CWD2, agentId: 'a', loaded: true });

    const { unmount } = renderList();
    expect(screen.getByText('Alpha Task')).toBeDefined();
    expect(screen.getByText('Beta Task')).toBeDefined();

    // Collapse all workspaces
    const collapseBtn = screen.getByRole('button', { name: /Collapse all workspaces|折叠全部工作区/i });
    fireEvent.click(collapseBtn);
    expect(screen.queryByText('Alpha Task')).toBeNull();
    expect(screen.queryByText('Beta Task')).toBeNull();

    // Search temporarily reveals matches even while collapsed
    const searchInput = screen.getByLabelText(/Search sessions|搜索会话/i);
    fireEvent.change(searchInput, { target: { value: 'Beta' } });
    expect(screen.getByText('Beta Task')).toBeDefined();
    fireEvent.change(searchInput, { target: { value: '' } });
    expect(screen.queryByText('Beta Task')).toBeNull();

    // Persists across remount
    unmount();
    renderList();
    expect(screen.queryByText('Alpha Task')).toBeNull();
    expect(screen.queryByText('Beta Task')).toBeNull();

    // Expand all workspaces
    const expandBtn = screen.getByRole('button', { name: /Expand all workspaces|展开全部工作区/i });
    fireEvent.click(expandBtn);
    expect(screen.getByText('Alpha Task')).toBeDefined();
    expect(screen.getByText('Beta Task')).toBeDefined();

    // Button hides in flat list mode
    fireEvent.click(screen.getByRole('button', { name: /Switch to flat list|切换为平铺列表/i }));
    expect(screen.queryByRole('button', { name: /Collapse all workspaces|Expand all workspaces|折叠全部工作区|展开全部工作区/i })).toBeNull();
  });

  it('reorders workspaces via drag handle onto workspace headers without triggering on child sessions', () => {
    const CWD2 = '/workspace-2';
    const CWD3 = '/workspace-3';
    acpStore.getState().addWorkspace(CWD2);
    acpStore.getState().addWorkspace(CWD3);
    addAgent('a');
    acpStore.getState().addSession({ id: 's-child', title: 'Child Session', cwd: CWD, agentId: 'a', loaded: true });
    renderList();

    const header3 = screen.getByTitle(CWD3);
    const header1 = screen.getByTitle(CWD);
    const childSessionRow = screen.getByText('Child Session').closest('[role="option"]') as HTMLElement;

    // Headers themselves are NOT draggable — only the left drag handle is!
    expect(header3.getAttribute('draggable')).toBeNull();
    expect(childSessionRow.getAttribute('draggable')).toBeNull();

    const handle3 = header3.querySelector('[draggable="true"]') as HTMLElement;
    expect(handle3).not.toBeNull();

    header1.getBoundingClientRect = () =>
      ({ top: 0, bottom: 40, height: 40, left: 0, right: 200, width: 200, x: 0, y: 0, toJSON: () => {} }) as DOMRect;

    const payload: Record<string, string> = {};
    const dt = {
      types: ['application/x-acp-workspace-cwd'],
      effectAllowed: 'none',
      dropEffect: 'none',
      setData: (type: string, val: string) => { payload[type] = val; },
      getData: (type: string) => payload[type] ?? '',
      setDragImage: () => {},
    };

    const dispatchDrag = (el: HTMLElement, type: string, clientY: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clientY', { value: clientY, configurable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
      act(() => {
        el.dispatchEvent(ev);
      });
    };

    // Dropping a dragged workspace onto a child session row inside CWD must NOT reorder workspaces
    dispatchDrag(handle3, 'dragstart', 200);
    dispatchDrag(childSessionRow, 'dragover', 10);
    dispatchDrag(childSessionRow, 'drop', 10);
    dispatchDrag(handle3, 'dragend', 10);
    expect(Array.from(acpStore.getState().workspaces.keys())).toEqual([CWD, CWD2, CWD3]);

    // Drop CWD3 onto top half of header1 -> CWD3 moves before CWD
    dispatchDrag(handle3, 'dragstart', 200);
    dispatchDrag(header1, 'dragover', 5);
    dispatchDrag(header1, 'drop', 5);
    dispatchDrag(handle3, 'dragend', 5);
    expect(Array.from(acpStore.getState().workspaces.keys())).toEqual([CWD3, CWD, CWD2]);

    // Drop CWD3 onto bottom half of header1 -> CWD3 moves after CWD
    dispatchDrag(handle3, 'dragstart', 5);
    dispatchDrag(header1, 'dragover', 35);
    dispatchDrag(header1, 'drop', 35);
    dispatchDrag(handle3, 'dragend', 35);
    expect(Array.from(acpStore.getState().workspaces.keys())).toEqual([CWD, CWD3, CWD2]);
  });

  it('supports 2-zone pinned/normal ordering, same-zone drag only, unpin-to-top, stable background finish, and active-only filter', () => {
    addAgent('a');
    acpStore.getState().addSession({
      id: 's-old',
      title: 'Old Session',
      cwd: CWD,
      agentId: 'a',
      loaded: true,
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    acpStore.getState().addSession({
      id: 's-mid',
      title: 'Mid Session',
      cwd: CWD,
      agentId: 'a',
      loaded: true,
      updatedAt: '2026-12-20T11:00:00.000Z',
    });
    acpStore.getState().addSession({
      id: 's-new',
      title: 'New Session',
      cwd: CWD,
      agentId: 'a',
      loaded: true,
      updatedAt: '2026-12-20T12:00:00.000Z',
    });

    renderList();
    const getTitles = () =>
      screen.getAllByRole('option').map((el) => el.textContent?.match(/(Old|Mid|New) Session/)?.[0]);

    // Initial fallback order by updatedAt desc
    expect(getTitles()).toEqual(['New Session', 'Mid Session', 'Old Session']);

    const makeOrderDrag = () => {
      const payload: Record<string, string> = {};
      const dt = {
        types: ['application/x-acp-session', 'application/x-acp-session-order'],
        effectAllowed: 'none',
        dropEffect: 'none',
        setData: (type: string, val: string) => { payload[type] = val; },
        getData: (type: string) => payload[type] ?? '',
        setDragImage: () => {},
      };
      return (el: HTMLElement, type: string, clientY: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clientY', { value: clientY, configurable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
        act(() => {
          el.dispatchEvent(ev);
        });
      };
    };

    const getRow = (title: string) =>
      screen.getAllByRole('option').find((el) => el.textContent?.includes(title)) as HTMLElement;

    const setRowRect = (el: HTMLElement) => {
      el.getBoundingClientRect = () =>
        ({ top: 0, bottom: 40, height: 40, left: 0, right: 200, width: 200, x: 0, y: 0, toJSON: () => {} }) as DOMRect;
    };

    // Reorder within Normal zone: drag Old Session before New Session
    const oldRow0 = getRow('Old Session');
    const newRow0 = getRow('New Session');
    setRowRect(newRow0);
    const dispatchNormal = makeOrderDrag();
    dispatchNormal(oldRow0.querySelector('[draggable="true"]') as HTMLElement, 'dragstart', 80);
    dispatchNormal(newRow0, 'dragover', 5);
    dispatchNormal(newRow0, 'drop', 5);
    dispatchNormal(oldRow0.querySelector('[draggable="true"]') as HTMLElement, 'dragend', 5);
    expect(getTitles()).toEqual(['Old Session', 'New Session', 'Mid Session']);

    // Background activity start & finish must NEVER shift list order!
    act(() => {
      sessionActivityStore.getState().setSessionActivity('s-mid', {
        runningTasks: 1,
        runningSubagents: 0,
        activePrompt: false,
      });
    });
    expect(getTitles()).toEqual(['Old Session', 'New Session', 'Mid Session']);

    // Active-only filter button appears with count 1 and filters strictly to Mid Session
    const activeFilterBtn = screen.getByRole('button', { name: /Show active sessions|仅显示活动会话/i });
    expect(activeFilterBtn.textContent).toContain('1');
    fireEvent.click(activeFilterBtn);
    expect(getTitles()).toEqual(['Mid Session']);
    fireEvent.click(screen.getByRole('button', { name: /Showing active sessions|正在仅显示活动会话/i }));
    expect(getTitles()).toEqual(['Old Session', 'New Session', 'Mid Session']);

    // Background activity finishes -> order STILL does not jump!
    act(() => {
      sessionActivityStore.getState().setSessionActivity('s-mid', null);
    });
    expect(getTitles()).toEqual(['Old Session', 'New Session', 'Mid Session']);

    // Pin Mid Session, then New Session -> Pinned: [New, Mid], Normal: [Old]
    fireEvent.click(getRow('Mid Session').querySelector('button[aria-pressed]')!);
    fireEvent.click(getRow('New Session').querySelector('button[aria-pressed]')!);
    expect(getTitles()).toEqual(['New Session', 'Mid Session', 'Old Session']);

    // Reorder within Pinned zone: drag Mid before New -> Pinned: [Mid, New], Normal: [Old]
    const pinnedNewRow = getRow('New Session');
    const pinnedMidRow = getRow('Mid Session');
    setRowRect(pinnedNewRow);
    const dispatchPinned = makeOrderDrag();
    dispatchPinned(pinnedMidRow.querySelector('[draggable="true"]') as HTMLElement, 'dragstart', 60);
    dispatchPinned(pinnedNewRow, 'dragover', 5);
    dispatchPinned(pinnedNewRow, 'drop', 5);
    dispatchPinned(pinnedMidRow.querySelector('[draggable="true"]') as HTMLElement, 'dragend', 5);
    expect(getTitles()).toEqual(['Mid Session', 'New Session', 'Old Session']);

    // Cross-zone drag (Pinned New onto Normal Old) must be DISALLOWED
    const pinnedNewRow2 = getRow('New Session');
    const normalOldRow2 = getRow('Old Session');
    setRowRect(normalOldRow2);
    const dispatchCross = makeOrderDrag();
    dispatchCross(pinnedNewRow2.querySelector('[draggable="true"]') as HTMLElement, 'dragstart', 40);
    dispatchCross(normalOldRow2, 'dragover', 35);
    dispatchCross(normalOldRow2, 'drop', 35);
    dispatchCross(pinnedNewRow2.querySelector('[draggable="true"]') as HTMLElement, 'dragend', 35);
    expect(getTitles()).toEqual(['Mid Session', 'New Session', 'Old Session']);

    // Unpin New Session -> moves to the VERY FRONT of Normal zone (ahead of Old Session)
    fireEvent.click(getRow('New Session').querySelector('button[aria-pressed]')!);
    expect(getTitles()).toEqual(['Mid Session', 'New Session', 'Old Session']);
  });
});

describe('session search fuzzy title & full-text toggle', () => {
  it('defaults to fuzzy title search without calling searchTranscripts, and switches immediately on toggle', async () => {
    addAgent('a');
    acpStore.getState().addSession({
      id: 's-gather',
      title: 'XPU5 独立带掩码 gather 提前调度',
      cwd: CWD,
      agentId: 'a',
      loaded: false,
      updatedAt: '2026-12-24T10:00:00.000Z',
    });
    acpStore.getState().addSession({
      id: 's-body-only',
      title: '无关标题会话',
      cwd: CWD,
      agentId: 'a',
      loaded: false,
      updatedAt: '2026-12-24T09:00:00.000Z',
    });

    const searchTranscripts = vi.fn().mockResolvedValue([
      {
        sessionId: 's-body-only',
        snippet: 'matched gather inside conversation body',
        matchCount: 3,
      },
    ]);
    platformRef.current = {
      sessionInspector: { searchTranscripts },
    };

    renderList();
    const input = screen.getByRole('textbox', { name: /Search sessions|搜索会话/i });
    const fullTextBtn = screen.getByRole('button', { name: /Enable full-text search|开启全文搜索/i });
    expect(fullTextBtn.getAttribute('aria-pressed')).toBe('false');

    // Multi-token + fuzzy typo query matches title locally without invoking full-text backend
    fireEvent.change(input, { target: { value: 'xpu5 gathr' } });
    expect(screen.getByText('XPU5 独立带掩码 gather 提前调度')).toBeDefined();
    expect(screen.queryByText('无关标题会话')).toBeNull();

    // Query matching body-only session in transcripts still does NOT call searchTranscripts when OFF
    fireEvent.change(input, { target: { value: 'gather' } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 320));
    });
    expect(searchTranscripts).not.toHaveBeenCalled();
    expect(screen.getByText('XPU5 独立带掩码 gather 提前调度')).toBeDefined();
    expect(screen.queryByText('无关标题会话')).toBeNull();

    // Clicking the inline toggle switches immediately to full-text search for the existing query
    fireEvent.click(fullTextBtn);
    expect(fullTextBtn.getAttribute('aria-pressed')).toBe('true');

    await waitFor(() => {
      expect(searchTranscripts).toHaveBeenCalledTimes(1);
      expect(screen.getByText('无关标题会话')).toBeDefined();
      expect(screen.getByText('matched gather inside conversation body')).toBeDefined();
    });

    // Clicking the toggle again immediately switches back to fuzzy title-only results
    fireEvent.click(fullTextBtn);
    expect(fullTextBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByText('无关标题会话')).toBeNull();
    expect(screen.queryByText('matched gather inside conversation body')).toBeNull();
    expect(screen.getByText('XPU5 独立带掩码 gather 提前调度')).toBeDefined();
  });
});
