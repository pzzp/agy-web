import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import React from 'react';
import { acpStore, sessionStore } from '@acp-components/core';
import type { SessionId, SessionMeta, AcpClient } from '@acp-components/core';
import { SESSION_DRAG_MIME } from '../../constants';
import { AcpContext } from '../../context/AcpContext';
import type { AcpContextValue } from '../../context/AcpContext';
import { PlatformContext } from '../../context/PlatformContext';
import type { Platform } from '../../context/PlatformContext';
import {
  clearSessionRuntimeCache,
  sessionActivityStore,
  setCachedSessionRuntime,
} from '../../hooks/useSessionActivity';
import { QUICK_CHAT_DRAFT_ID, quickChatStore } from '../../hooks/useQuickChat';
import { SessionPanes } from './SessionPanes';

// Stub ChatView: expose which session, pane, visibility, and share state each slot renders.
vi.mock('../chat-view/ChatView', () => ({
  ChatView: ({
    paneId,
    sessionId,
    shareMode,
    editingShareId,
    isVisible = true,
    isActivePane = true,
  }: {
    paneId?: string;
    sessionId: SessionId;
    shareMode?: boolean;
    editingShareId?: string | null;
    isVisible?: boolean;
    isActivePane?: boolean;
  }) => (
    <div
      data-testid={isVisible ? 'acp-pane-chat' : 'acp-pane-chat-hidden'}
      data-pane={paneId ?? ''}
      data-session={sessionId}
      data-visible={isVisible ? 'true' : 'false'}
      data-active-pane={isActivePane ? 'true' : 'false'}
      data-share-mode={shareMode ? 'true' : 'false'}
      data-editing-share={editingShareId ?? ''}
    />
  ),
}));

// Mock only selectSession: the drop path's contract is "call selectSession on
// drop" (mirroring the click path in SessionList). Mocking it here keeps the
// real async loadSession chain out of this component test (whether it actually
// loads is covered in core sessions tests), so the assertion stays focused on
// the wiring -- that the dropped session's client is passed through. The spy is
// synchronous so it leaves no floating promise behind.
const { selectSessionSpy, loadSessionSpy } = vi.hoisted(() => ({
  selectSessionSpy: vi.fn(() => { }),
  loadSessionSpy: vi.fn(async () => { }),
}));
vi.mock('@acp-components/core', async (importActual) => {
  const actual = await importActual<typeof import('@acp-components/core')>();
  return {
    ...actual,
    selectSession: selectSessionSpy,
    loadSession: loadSessionSpy,
    syncOrLoadSession: loadSessionSpy,
  };
});

// Minimal AcpClient stub: selectSession is mocked above, so the drop path never
// touches the real client. Cast satisfies the AcpClient type at compile time.
const mockClient = { __mock: true } as unknown as AcpClient;

const mockAcpContext: AcpContextValue = {
  getClient: () => mockClient,
  agents: [],
  addAgent: vi.fn(async () => { }),
  removeAgent: vi.fn(async () => { }),
  builtinAgentIds: new Set<string>(),
  isReady: true,
};

// Build a mock DataTransfer carrying `sid` under the session drag MIME. jsdom's
// real DragEvent would wrap/drop the payload, so we attach this object directly
// to the dispatched event (see dropAt).
function makeDataTransfer(sid: SessionId) {
  return {
    types: [SESSION_DRAG_MIME],
    getData: (mime: string) => (mime === SESSION_DRAG_MIME ? sid : ''),
    setData: () => { },
    dropEffect: 'none' as const,
    effectAllowed: 'all' as const,
  };
}

// Dispatch dragenter + dragover (commit the computed drop target) then drop
// (read it back and route to insert/replace). Each phase runs in its own act so
// the dropTargetRef is committed before the drop handler reads it.
function dropAt(el: HTMLElement, sid: SessionId, clientX: number) {
  const dt = makeDataTransfer(sid);
  const fire = (type: string) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clientX', { value: clientX, configurable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
    el.dispatchEvent(ev);
  };
  act(() => {
    fire('dragenter');
    fire('dragover');
  });
  act(() => {
    fire('drop');
  });
}

// Like dropAt but stops after dragover, leaving the drop overlay visible so a
// test can assert which drop zone tint rendered before the drop is committed.
function hoverAt(el: HTMLElement, sid: SessionId, clientX: number) {
  const dt = makeDataTransfer(sid);
  const fire = (type: string) => {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clientX', { value: clientX, configurable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: dt, configurable: true });
    el.dispatchEvent(ev);
  };
  act(() => {
    fire('dragenter');
    fire('dragover');
  });
}

// Reset the drag state so the component is not left mid-drag when the test
// ends (a deferred re-render otherwise runs after jsdom tears down `window`).
function leaveDrag(el: HTMLElement) {
  act(() => {
    el.dispatchEvent(new Event('dragleave', { bubbles: true, cancelable: true }));
  });
}

function seedStore(ids: SessionId[]) {
  const sessions = new Map<SessionId, SessionMeta>();
  for (const id of ids) {
    sessions.set(id, { id, title: id, cwd: '/ws', agentId: 'a', loaded: true });
  }
  const workspaces = new Map([
    ['/ws', { cwd: '/ws', sessions, sessionListCursors: new Map() }],
  ]);
  acpStore.setState({
    workspaces,
    activeSessionId: ids[0] ?? null,
    pendingAuth: null,
    agents: new Map(),
  });
}

// Fixed 1000px-wide container so computeDropTarget's gap/pane thresholds are
// deterministic. Mocked on the root div that holds containerRef.
function mockRect(el: HTMLElement) {
  el.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      width: 1000,
      height: 600,
      right: 1000,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => { },
    }) as DOMRect;
}

function paneSessions(): string[] {
  return screen
    .getAllByTestId('acp-pane-chat')
    .map((el) => el.getAttribute('data-session') ?? '');
}

function mount(activeId: SessionId) {
  const { container } = render(
    <AcpContext.Provider value={mockAcpContext}>
      <SessionPanes sessionId={activeId} />
    </AcpContext.Provider>,
  );
  const root = container.firstElementChild as HTMLElement;
  mockRect(root);
  return root;
}

beforeEach(() => {
  window.sessionStorage.removeItem('acp:split-panes');
  clearSessionRuntimeCache();
  sessionActivityStore.setState({ bySession: {}, hydrated: false, epoch: 0, runtimeRevisions: {} });
  seedStore(['s1', 's2', 's3', 's4', 's5']);
  selectSessionSpy.mockClear();
  loadSessionSpy.mockClear();
});

describe('SessionPanes drop targeting', () => {
  it('inserts a new pane after the active pane when dropped on its right half', () => {
    const root = mount('s1');
    // Single 1000px pane: x=995 is past the center (500), so the right half
    // inserts a new pane after it.
    dropAt(root, 's2', 995);
    expect(paneSessions()).toEqual(['s1', 's2']);
  });

  it('inserts a new pane before the active pane when dropped on its left half', () => {
    const root = mount('s1');
    // x=100 is left of the center (500), so the left half inserts before it.
    dropAt(root, 's2', 100);
    expect(paneSessions()).toEqual(['s2', 's1']);
  });

  it('focuses without rearranging when dropping an already-shown session', () => {
    const root = mount('s1');
    dropAt(root, 's2', 995); // append -> [s1, s2]
    // Dropping s2 again (left half of pane 0 -> insert before pane 0) would
    // duplicate it; instead it focuses s2's existing pane with no rearrange.
    dropAt(root, 's2', 100);
    expect(paneSessions()).toEqual(['s1', 's2']);
  });

  it('replaces the pane under the cursor when dropping at the pane cap', () => {
    const root = mount('s1');
    dropAt(root, 's2', 995); // -> [s1, s2]
    dropAt(root, 's3', 995); // -> [s1, s2, s3]
    dropAt(root, 's4', 995); // -> [s1, s2, s3, s4] (cap reached)
    // At the cap a drop replaces the pane under the cursor instead of
    // inserting. x=375 lands in the middle of pane 1 (s2): replace it with s5.
    dropAt(root, 's5', 375);
    expect(paneSessions()).toEqual(['s1', 's5', 's3', 's4']);
  });

  it('replaces the trailing pane when dropping past the last pane at the cap', () => {
    const root = mount('s1');
    dropAt(root, 's2', 995); // -> [s1, s2]
    dropAt(root, 's3', 995); // -> [s1, s2, s3]
    dropAt(root, 's4', 995); // -> [s1, s2, s3, s4] (cap reached)
    // At the cap the trailing right half can no longer insert; it replaces the
    // last pane instead.
    dropAt(root, 's5', 995);
    expect(paneSessions()).toEqual(['s1', 's2', 's3', 's5']);
  });

  it('tints only the hovered half of a pane while dragging below the cap', () => {
    const root = mount('s1');
    // Right half of the single pane -> an insert-after tint on the right half,
    // not a full-pane tint.
    hoverAt(root, 's2', 995);
    expect(root.querySelector('[data-acp-drop-zone="right"]')).not.toBeNull();
    expect(root.querySelector('[data-acp-drop-zone="full"]')).toBeNull();
    leaveDrag(root);
  });

  it('tints the whole pane when dragging at the pane cap', () => {
    const root = mount('s1');
    dropAt(root, 's2', 995); // -> [s1, s2]
    dropAt(root, 's3', 995); // -> [s1, s2, s3]
    dropAt(root, 's4', 995); // -> [s1, s2, s3, s4] (cap reached)
    // At the cap a drop replaces a pane, so the tint covers the whole pane
    // under the cursor instead of a half.
    hoverAt(root, 's5', 375);
    expect(root.querySelector('[data-acp-drop-zone="full"]')).not.toBeNull();
    expect(root.querySelector('[data-acp-drop-zone="left"]')).toBeNull();
    expect(root.querySelector('[data-acp-drop-zone="right"]')).toBeNull();
    leaveDrag(root);
  });

  it('loads the dropped session by calling selectSession with its client', () => {
    // The drop path must load a dropped session, mirroring the click path in
    // SessionList. selectSession sets the session active AND fetches its
    // history when meta.loaded is false; without it a listed-but-never-opened
    // session renders an empty chat (ChatView reads messages populated by
    // loadSession). Here we assert the drop calls selectSession(client, sid).
    const root = mount('s1');
    dropAt(root, 's2', 995);
    expect(selectSessionSpy).toHaveBeenCalledWith(mockClient, 's2');
  });

  it('renders subagent summary chip beside the title, supports nested subagents, and returns to parent', () => {
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().updateSubagent('s1', {
      sessionId: 'sub-1',
      title: 'Code Reviewer',
      state: { state: 'idle' },
    });
    sessionStore.getState().ensureSession('sub-1');
    sessionStore.getState().addMessage('sub-1', {
      id: 'm1',
      role: 'agent',
      timestamp: 1,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Reviewed' }] }],
    });
    sessionStore.getState().updateSubagent('sub-1', {
      sessionId: 'sub-2',
      title: 'Security Auditor',
      state: { state: 'idle' },
    });
    sessionStore.getState().ensureSession('sub-2');

    mount('s1');
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-session')).toBe('s1');

    // Click the compact subagent summary chip next to the title
    fireEvent.click(screen.getByRole('button', { name: /Subagents 1|子代理 1/i }));
    fireEvent.click(screen.getByRole('button', { name: /Code Reviewer/i }));
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-session')).toBe('sub-1');

    // Nested subagent chip appears to the right of Code Reviewer
    fireEvent.click(screen.getByRole('button', { name: /Subagents 1|子代理 1/i }));
    fireEvent.click(screen.getByRole('button', { name: /Security Auditor/i }));
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-session')).toBe('sub-2');

    // Clicking the main session title returns directly to the parent session
    fireEvent.click(screen.getByText('s1'));
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-session')).toBe('s1');
  });

  it('shows plan and background task summary chips in the header and hides them while loading history', () => {
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().setPlan('s1', [
      { content: 'Inspect repo', status: 'completed', priority: 'high' },
      { content: 'Run tests', status: 'in_progress', priority: 'medium' },
    ]);
    sessionStore.getState().upsertToolCall('s1', {
      toolCallId: 'tc-run-1',
      name: 'run_command',
      kind: 'execute',
      title: 'Run vitest',
      status: 'in_progress',
      content: [],
    });

    // While history is replaying, transient plan and pending commands must not flicker in header
    sessionStore.getState().setIsLoadingHistory('s1', true);
    mount('s1');
    expect(screen.queryByRole('button', { name: /Plan 1\/2|计划 1\/2/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Tasks 1\/1|任务 1\/1/i })).toBeNull();

    // Once loading finishes, both compact summary chips render and open detail popovers on click
    act(() => {
      sessionStore.getState().setIsLoadingHistory('s1', false);
    });

    const planChip = screen.getByRole('button', { name: /Plan 1\/2|计划 1\/2/i });
    fireEvent.click(planChip);
    expect(screen.getByText('Inspect repo')).toBeTruthy();
    expect(screen.getByText('Run tests')).toBeTruthy();

    const taskChip = screen.getByRole('button', { name: /Tasks 1\/1|任务 1\/1/i });
    fireEvent.click(taskChip);
    expect(screen.getByText('Run vitest')).toBeTruthy();
  });

  it('supports two-step manual kill for running background tasks', async () => {
    seedStore(['s1']);
    let killed = false;
    const killTask = vi.fn(async () => {
      killed = true;
      return { ok: true, killedPids: [4242], message: 'Killed' };
    });
    const getRuntime = vi.fn(async () => ({
      subagents: [],
      tasks: [
        {
          taskId: 'task-99',
          summary: 'Long sleep job',
          commandLine: 'sleep 300',
          status: (killed ? 'cancelled' : 'running') as 'running' | 'cancelled',
        },
      ],
    }));

    const mockPlatform = {
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime, killTask },
    } as unknown as Platform;

    render(
      <PlatformContext.Provider value={mockPlatform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const taskChip = await screen.findByRole('button', { name: /Tasks 1\/1|任务 1\/1/i });
    fireEvent.click(taskChip);
    expect(screen.getByText('Long sleep job')).toBeTruthy();

    const killBtn = screen.getByRole('button', { name: /Kill/i });
    // First click arms inline confirmation without calling killTask yet.
    fireEvent.click(killBtn);
    expect(killTask).not.toHaveBeenCalled();

    // Second click confirms and invokes killTask with sessionId, taskId, and commandLine.
    const confirmBtn = screen.getByRole('button', { name: /Confirm\?|确认终止\?/i });
    fireEvent.click(confirmBtn);
    await vi.waitFor(() => {
      expect(killTask).toHaveBeenCalledWith('s1', 'task-99', 'sleep 300');
    });
  });

  it('marks task completed and clears stuck ACP toolCall when killed process no longer exists', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().upsertToolCall('s1', {
      toolCallId: 'tc-stale-1',
      title: 'Stale command',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'sleep 999', toolSummary: 'Stale sleep job' },
    });

    let resolved = false;
    const killTask = vi.fn(async () => {
      resolved = true;
      return {
        ok: true,
        killedPids: [],
        status: 'completed' as const,
        alreadyExited: true,
        message: 'Process not found (already exited); marked task as exited',
      };
    });
    const getRuntime = vi.fn(async () => ({
      subagents: [],
      tasks: [
        {
          taskId: 'task-88',
          summary: 'Stale sleep job',
          commandLine: 'sleep 999',
          status: (resolved ? 'completed' : 'running') as 'running' | 'completed',
        },
      ],
    }));

    const mockPlatform = {
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime, killTask },
    } as unknown as Platform;

    render(
      <PlatformContext.Provider value={mockPlatform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const taskChip = await screen.findByRole('button', { name: /Tasks 1\/1|任务 1\/1/i });
    fireEvent.click(taskChip);

    const killBtns = screen.getAllByRole('button', { name: /Kill/i });
    expect(killBtns).toHaveLength(1);
    fireEvent.click(killBtns[0]);
    const confirmBtn = screen.getByRole('button', { name: /Confirm\?|确认终止\?/i });
    fireEvent.click(confirmBtn);

    await vi.waitFor(() => {
      expect(killTask).toHaveBeenCalled();
      expect(sessionStore.getState().sessions.get('s1')?.pendingToolCalls.get('tc-stale-1')?.status).toBe('completed');
      expect(screen.queryByRole('button', { name: /Kill/i })).toBeNull();
    });
  });

  it('persists split-pane layout to sessionStorage and restores across remounts', () => {
    const root = mount('s1');
    dropAt(root, 's2', 995);
    expect(paneSessions()).toEqual(['s1', 's2']);

    const saved = JSON.parse(window.sessionStorage.getItem('acp:split-panes') || '{}');
    expect(saved.panes).toEqual(['s1', 's2']);
    expect(saved.widths).toHaveLength(2);
  });

  it('reloads a subagent transcript when re-selected after previously loading while running, and supports two-step dismiss', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().ensureSession('sub-run');
    sessionStore.getState().addMessage('sub-run', {
      id: 'partial-1',
      role: 'agent',
      timestamp: 1,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'partial' }] }],
    });

    let dismissed = false;
    const dismissSubagent = vi.fn(async () => {
      dismissed = true;
      return { ok: true, message: 'Dismissed' };
    });
    const getRuntime = vi.fn(async (sid: string) => ({
      subagents:
        sid === 's1'
          ? [
              {
                sessionId: 'sub-run',
                role: 'Worker A',
                status: (dismissed ? 'completed' : 'running') as 'running' | 'completed',
              },
            ]
          : [],
      tasks: [],
    }));
    const mockPlatform = {
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime, dismissSubagent },
    } as unknown as Platform;

    render(
      <PlatformContext.Provider value={mockPlatform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const subChip = await screen.findByRole('button', { name: /Subagents 1\/1|子代理 1\/1/i });
    fireEvent.click(subChip);

    // Select running subagent: loads via coreLoadSession even though partial message exists.
    fireEvent.click(screen.getByRole('button', { name: /Worker A/i }));
    await vi.waitFor(() => {
      expect(loadSessionSpy).toHaveBeenCalledWith(mockClient, 'sub-run', '/ws');
    });

    // Open subagent popover again and perform two-step dismiss.
    const selectedChip = screen.getByRole('button', { name: /Worker A/i });
    fireEvent.click(selectedChip);
    const dismissBtn = screen.getByRole('button', { name: /Dismiss|标记结束/i });
    fireEvent.click(dismissBtn);
    expect(dismissSubagent).not.toHaveBeenCalled();

    const confirmBtn = screen.getByRole('button', { name: /Confirm\?|确认结束\?/i });
    fireEvent.click(confirmBtn);
    await vi.waitFor(() => {
      expect(dismissSubagent).toHaveBeenCalledWith('s1', 'sub-run');
    });
  });

  it('loads restored non-active split pane (s2) when !meta.loaded once agent is connected', async () => {
    window.sessionStorage.setItem(
      'acp:split-panes',
      JSON.stringify({ panes: ['s1', 's2'], activePane: 0, widths: [50, 50] }),
    );
    const sessions = new Map<SessionId, SessionMeta>([
      ['s1', { id: 's1', title: 's1', cwd: '/ws', agentId: 'a', loaded: true }],
      ['s2', { id: 's2', title: 's2', cwd: '/ws', agentId: 'a', loaded: false }],
    ]);
    acpStore.setState({
      workspaces: new Map([['/ws', { cwd: '/ws', sessions, sessionListCursors: new Map() }]]),
      activeSessionId: 's1',
      pendingAuth: null,
      agents: new Map([
        ['a', { id: 'a', name: 'Agent A', status: 'connecting', agentInfo: null, capabilities: null, authMethods: [], configOptions: [], availableCommands: [] }],
      ]),
    });

    mount('s1');
    expect(paneSessions()).toEqual(['s1', 's2']);
    // Agent is still connecting — must not load yet
    expect(loadSessionSpy).not.toHaveBeenCalled();

    // Once agent becomes connected, non-active pane s2 auto-loads and marks loaded: true
    act(() => {
      acpStore.setState((prev) => {
        const nextAgents = new Map(prev.agents);
        nextAgents.set('a', {
          id: 'a',
          name: 'Agent A',
          status: 'connected',
          agentInfo: null,
          capabilities: null,
          authMethods: [],
          configOptions: [],
          availableCommands: [],
        });
        return { agents: nextAgents };
      });
    });

    await vi.waitFor(() => {
      expect(loadSessionSpy).toHaveBeenCalledTimes(1);
      expect(loadSessionSpy).toHaveBeenCalledWith(mockClient, 's2', '/ws');
    });
    await vi.waitFor(() => {
      expect(acpStore.getState().workspaces.get('/ws')?.sessions.get('s2')?.loaded).toBe(true);
    });
  });

  it('triggers loading in focusPane when a focused pane session has !meta.loaded', async () => {
    // Reject first auto-load so s2 stays loaded: false, then succeed when user focuses pane 1.
    loadSessionSpy.mockRejectedValueOnce(new Error('transient'));
    window.sessionStorage.setItem(
      'acp:split-panes',
      JSON.stringify({ panes: ['s1', 's2'], activePane: 0, widths: [50, 50] }),
    );
    const sessions = new Map<SessionId, SessionMeta>([
      ['s1', { id: 's1', title: 's1', cwd: '/ws', agentId: 'a', loaded: true }],
      ['s2', { id: 's2', title: 's2', cwd: '/ws', agentId: 'a', loaded: false }],
    ]);
    acpStore.setState({
      workspaces: new Map([['/ws', { cwd: '/ws', sessions, sessionListCursors: new Map() }]]),
      activeSessionId: 's1',
      pendingAuth: null,
      agents: new Map([
        ['a', { id: 'a', name: 'Agent A', status: 'connected', agentInfo: null, capabilities: null, authMethods: [], configOptions: [], availableCommands: [] }],
      ]),
    });

    mount('s1');
    await vi.waitFor(() => {
      expect(loadSessionSpy).toHaveBeenCalledTimes(1);
    });
    // Flush the rejected promise's catch/finally so loadingPanesRef clears before focusing pane 1
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // First attempt rejected so s2 is still unloaded
    expect(acpStore.getState().workspaces.get('/ws')?.sessions.get('s2')?.loaded).toBe(false);

    // Focusing pane 1 retries loading s2 and marks it loaded
    const chatEls = screen.getAllByTestId('acp-pane-chat');
    fireEvent.mouseDown(chatEls[1]);

    await vi.waitFor(() => {
      expect(loadSessionSpy).toHaveBeenCalledTimes(2);
      expect(acpStore.getState().workspaces.get('/ws')?.sessions.get('s2')?.loaded).toBe(true);
    });
  });

  it('refreshes level-1 parent on activity revision while viewing a running level-2 nested subagent and auto-reloads on completion', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().ensureSession('sub-1');
    sessionStore.getState().ensureSession('sub-2');

    let sub2Completed = false;
    const getRuntime = vi.fn(async (sid: string) => {
      if (sid === 's1') {
        return {
          subagents: [{ sessionId: 'sub-1', role: 'Level 1', status: 'running' as const }],
          tasks: [],
        };
      }
      if (sid === 'sub-1') {
        return {
          subagents: [
            {
              sessionId: 'sub-2',
              role: 'Level 2',
              status: (sub2Completed ? 'completed' : 'running') as 'running' | 'completed',
            },
          ],
          tasks: [],
        };
      }
      return { subagents: [], tasks: [] };
    });
    const mockPlatform = {
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime },
    } as unknown as Platform;

    render(
      <PlatformContext.Provider value={mockPlatform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    // Flush root runtime fetch
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open Level 1 subagent
    fireEvent.click(screen.getByRole('button', { name: /Subagents 1\/1|子代理 1\/1/i }));
    fireEvent.click(screen.getByRole('button', { name: /Level 1/i }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open Level 2 nested subagent
    fireEvent.click(screen.getByRole('button', { name: /Subagents 1\/1|子代理 1\/1/i }));
    fireEvent.click(screen.getByRole('button', { name: /Level 2/i }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    loadSessionSpy.mockClear();
    getRuntime.mockClear();

    // Mark Level 2 subagent completed on the host and push an activity revision event
    sub2Completed = true;
    await act(async () => {
      sessionActivityStore.getState().bumpRuntimeRevision('sub-1');
      await Promise.resolve();
      await Promise.resolve();
    });

    // Parent sub-1 refreshes on event push, causing sub-2 to transition to completed and auto-reload
    await vi.waitFor(() => {
      expect(getRuntime).toHaveBeenCalledWith('sub-1');
      expect(loadSessionSpy).toHaveBeenCalledWith(mockClient, 'sub-2', '/ws');
    });
  });

  it('does not cross-load a running subagent when switching sessions or reloading root history', async () => {
    const sessionsWs1 = new Map<SessionId, SessionMeta>([
      ['sA', { id: 'sA', title: 'Session A', cwd: '/ws1', agentId: 'a1', loaded: true }],
    ]);
    const sessionsWs2 = new Map<SessionId, SessionMeta>([
      ['sB', { id: 'sB', title: 'Session B', cwd: '/ws2', agentId: 'a2', loaded: true }],
    ]);
    acpStore.setState({
      workspaces: new Map([
        ['/ws1', { cwd: '/ws1', sessions: sessionsWs1, sessionListCursors: new Map() }],
        ['/ws2', { cwd: '/ws2', sessions: sessionsWs2, sessionListCursors: new Map() }],
      ]),
      activeSessionId: 'sA',
      pendingAuth: null,
      agents: new Map([
        ['a1', { id: 'a1', name: 'Agent 1', status: 'connected', agentInfo: null, capabilities: null, authMethods: [] }],
        ['a2', { id: 'a2', name: 'Agent 2', status: 'connected', agentInfo: null, capabilities: null, authMethods: [] }],
      ]),
    });
    sessionStore.getState().ensureSession('sA');
    sessionStore.getState().ensureSession('sB');

    const client1 = { id: 'client-1' };
    const client2 = { id: 'client-2' };
    const ctx = {
      ...mockAcpContext,
      getClient: (agentId: string) => (agentId === 'a1' ? client1 : client2),
    } as unknown as AcpContextValue;

    const getRuntime = vi.fn(async (sid: string) => {
      if (sid === 'sA') {
        return {
          subagents: [{ sessionId: 'sub-running-1', role: 'Running Sub', status: 'running' as const }],
          tasks: [],
        };
      }
      return { subagents: [], tasks: [] };
    });

    const mockPlatform = {
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime },
    } as unknown as Platform;

    const { rerender } = render(
      <PlatformContext.Provider value={mockPlatform}>
        <AcpContext.Provider value={ctx}>
          <SessionPanes sessionId="sA" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const subChip = await screen.findByRole('button', { name: /Subagents 1\/1|子代理 1\/1/i });
    fireEvent.click(subChip);
    fireEvent.click(screen.getByRole('button', { name: /Running Sub/i }));
    await vi.waitFor(() => {
      expect(loadSessionSpy).toHaveBeenCalledWith(client1, 'sub-running-1', '/ws1');
    });

    loadSessionSpy.mockClear();

    // Case B: root history reload while viewing running subagent must NOT reload sub-running-1.
    act(() => {
      sessionStore.getState().setIsLoadingHistory('sA', true);
    });
    act(() => {
      sessionStore.getState().setIsLoadingHistory('sA', false);
    });
    expect(loadSessionSpy).not.toHaveBeenCalled();

    // Case A: switching root pane from sA to sB must NOT load sub-running-1 with client2 / /ws2.
    rerender(
      <PlatformContext.Provider value={mockPlatform}>
        <AcpContext.Provider value={ctx}>
          <SessionPanes sessionId="sB" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadSessionSpy).not.toHaveBeenCalledWith(client2, 'sub-running-1', '/ws2');
    expect(loadSessionSpy).not.toHaveBeenCalledWith(client1, 'sub-running-1', '/ws1');
  });

  it('keeps the active pane mounted when a draft session is replaced by a real session and removed in the same render', () => {
    acpStore.getState().addWorkspace('/ws');
    acpStore.getState().addAgent({
      id: 'a1',
      name: 'Agent 1',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
    acpStore.getState().addSession({
      id: 'draft:abc',
      cwd: '/ws',
      agentId: 'a1',
      loaded: true,
      title: 'New Session',
    });
    sessionStore.getState().ensureSession('draft:abc');

    const { rerender } = render(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId="draft:abc" />
      </AcpContext.Provider>,
    );

    expect(paneSessions()).toEqual(['draft:abc']);

    // Simulate materializeDraftAndSend: add real session, switch active sessionId,
    // and discard draft:abc in the same commit.
    act(() => {
      acpStore.getState().addSession({
        id: 'real-1',
        cwd: '/ws',
        agentId: 'a1',
        loaded: true,
        title: 'Real Session',
      });
      sessionStore.getState().ensureSession('real-1');
      acpStore.getState().removeSession('draft:abc');
      sessionStore.getState().removeSession('draft:abc');
    });

    rerender(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId="real-1" />
      </AcpContext.Provider>,
    );

    expect(screen.queryByText('chat.emptyState')).toBeNull();
    expect(paneSessions()).toEqual(['real-1']);
  });

  it('deduplicates an in-progress ACP run_command against its matching running host background task', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().upsertToolCall('s1', {
      toolCallId: 'call-82op-1',
      name: 'run_command',
      kind: 'execute',
      title: 'Run 82-op legacy_auto L1-L3 verification',
      status: 'in_progress',
      rawInput: {
        toolSummary: 'Run 82-op legacy_auto L1-L3 verification',
        CommandLine: "bash -c 'python3 verify_legacy.py --jobs 16'",
      },
      content: [],
    });

    const getRuntime = vi.fn(async () => ({
      subagents: [],
      tasks: [
        {
          taskId: 'task-15543',
          toolCallId: 'call-82op-1',
          summary: 'Run 82-op legacy_auto L1-L3 verification',
          commandLine: "bash -c 'python3 verify_legacy.py --jobs 16'",
          status: 'running' as const,
          createdAt: '2026-12-27T07:57:14Z',
          logPath: '/tmp/task-15543.log',
          tail: 'kbench/fused_inplace_qknorm | ok',
        },
        {
          taskId: 'task-15530',
          summary: 'Re-run Mars XPU4 softmax_a',
          status: 'completed' as const,
          createdAt: '2026-12-27T07:53:00Z',
        },
      ],
    }));

    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime },
    };

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const tasksBtn = await screen.findByRole('button', { name: /Tasks 1\/2|任务 1\/2/i });
    fireEvent.click(tasksBtn);

    // Only the single rich host task entry should appear — no bare duplicate from pendingToolCalls.
    const matches = await screen.findAllByText('Run 82-op legacy_auto L1-L3 verification');
    expect(matches).toHaveLength(1);
    expect(screen.getByText('task-15543')).toBeDefined();
    expect(screen.getByText('kbench/fused_inplace_qknorm | ok')).toBeDefined();
  });

  it('treats host runtime as single source of truth when idle or for earlier turns, and includes current-turn foreground commands while streaming', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');
    // Earlier turn has a stuck `in_progress` command (e.g. legacy un-folded history or crashed agent),
    // followed by a newer turn with a foreground `in_progress` command.
    sessionStore.getState().addMessage('s1', {
      id: 'u1',
      role: 'user',
      timestamp: 1,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Earlier turn' }] }],
    });
    sessionStore.getState().upsertToolCall('s1', {
      toolCallId: 'call-historical-ghost',
      name: 'run_command',
      kind: 'execute',
      title: 'Stale historical command',
      status: 'in_progress',
      content: [],
    });
    sessionStore.getState().addMessage('s1', {
      id: 'u2',
      role: 'user',
      timestamp: 2,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Latest turn' }] }],
    });
    sessionStore.getState().upsertToolCall('s1', {
      toolCallId: 'call-current-fg',
      name: 'run_command',
      kind: 'execute',
      title: 'Live foreground command',
      status: 'in_progress',
      content: [],
    });

    const getRuntime = vi.fn(async () => ({
      subagents: [],
      tasks: [{ taskId: 'task-done-1', summary: 'Earlier finished job', status: 'completed' as const }],
    }));
    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime },
    };

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    // Idle session with host inspector: 0 running tasks (only the 1 finished host task),
    // neither the historical ghost nor the stale current-turn command leaks into Tasks.
    await screen.findByRole('button', { name: /Tasks 1|任务 1/i });
    expect(screen.queryByRole('button', { name: /Tasks \d+\/\d+|任务 \d+\/\d+/i })).toBeNull();

    // While actively streaming: ONLY the current-turn foreground command supplements host tasks
    // (1/2, NOT 2/3 — the earlier turn's historical ghost is still excluded).
    act(() => {
      sessionStore.getState().setIsStreaming('s1', true);
    });
    const activeBtn = await screen.findByRole('button', { name: /Tasks 1\/2|任务 1\/2/i });
    fireEvent.click(activeBtn);
    expect(await screen.findByText('Live foreground command')).toBeDefined();
    expect(screen.queryByText('Stale historical command')).toBeNull();
  });

  it('subscribes to live task log tails only while the Tasks popover is open and unsubscribes on close', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');

    let emitTails: ((tails: Record<string, string>) => void) | null = null;
    const unsubscribe = vi.fn();
    const subscribeTaskTails = vi.fn(
      (_sid: string, _ids: string[], onTails: (tails: Record<string, string>) => void) => {
        emitTails = onTails;
        return unsubscribe;
      },
    );
    const getRuntime = vi.fn(async () => ({
      subagents: [],
      tasks: [
        {
          taskId: 'task-99',
          summary: 'Streamed build job',
          status: 'running' as const,
          tail: 'initial output',
        },
      ],
    }));

    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime, subscribeTaskTails },
    };

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const tasksBtn = await screen.findByRole('button', { name: /Tasks 1\/1|任务 1\/1/i });
    // Popover closed: no tail subscription active
    expect(subscribeTaskTails).not.toHaveBeenCalled();

    // Open popover: tail stream subscribes for running task
    fireEvent.click(tasksBtn);
    await vi.waitFor(() => {
      expect(subscribeTaskTails).toHaveBeenCalledWith('s1', ['task-99'], expect.any(Function));
    });

    // Live SSE tail push updates popover output in place
    act(() => {
      emitTails?.({ 'task-99': 'live streamed line 2' });
    });
    expect(await screen.findByText('live streamed line 2')).toBeDefined();

    // Close popover: tail subscription tears down immediately
    fireEvent.click(tasksBtn);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('orders subagents by start time descending with the newest at the top', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');

    const getRuntime = vi.fn(async () => ({
      subagents: [
        {
          sessionId: 'sub-old',
          role: 'Oldest Worker',
          status: 'completed' as const,
          createdAt: '2026-12-15T07:53:03.254Z',
        },
        {
          sessionId: 'sub-mid',
          role: 'Middle Worker',
          status: 'completed' as const,
          createdAt: '2026-12-20T10:00:00.000Z',
        },
        {
          sessionId: 'sub-new',
          role: 'Newest Worker',
          status: 'running' as const,
          createdAt: '2026-12-27T09:17:01.917Z',
        },
      ],
      tasks: [],
    }));

    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime },
    };

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const subChip = await screen.findByRole('button', { name: /Subagents 1\/3|子代理 1\/3/i });
    fireEvent.click(subChip);

    const newest = await screen.findByText('Newest Worker');
    const middle = screen.getByText('Middle Worker');
    const oldest = screen.getByText('Oldest Worker');

    expect(newest.compareDocumentPosition(middle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(middle.compareDocumentPosition(oldest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('binds plan, background tasks, SSE log tailing, and task kill to the currently viewed agent session', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().setPlan('s1', [
      { content: 'Root step 1', status: 'in_progress', priority: 'high' },
    ]);
    sessionStore.getState().ensureSession('sub-1');
    sessionStore.getState().setPlan('sub-1', [
      { content: 'Subagent step A', status: 'completed', priority: 'high' },
      { content: 'Subagent step B', status: 'in_progress', priority: 'medium' },
    ]);

    const killTask = vi.fn(async () => ({ ok: true, status: 'cancelled' as const }));
    const unsubscribe = vi.fn();
    const subscribeTaskTails = vi.fn(
      (_sid: string, _ids: string[], _onTails: (tails: Record<string, string>) => void) => unsubscribe,
    );
    const getRuntime = vi.fn(async (sid: string) => {
      if (sid === 's1') {
        return {
          subagents: [
            {
              sessionId: 'sub-1',
              role: 'Benchmark Worker',
              status: 'running' as const,
              createdAt: '2026-12-27T09:17:01.000Z',
            },
          ],
          tasks: [
            {
              taskId: 'task-root',
              summary: 'Main agent build',
              status: 'running' as const,
              tail: 'root log line',
            },
          ],
        };
      }
      if (sid === 'sub-1') {
        return {
          subagents: [],
          tasks: [
            {
              taskId: 'task-sub-152',
              summary: 'Subagent simulator sweep',
              commandLine: 'python run_sweep.py',
              status: 'running' as const,
              tail: 'subagent log line',
            },
          ],
        };
      }
      return { subagents: [], tasks: [] };
    });

    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime, killTask, subscribeTaskTails },
    };

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    // On root session: displays root plan (0/1) and root task
    expect(await screen.findByRole('button', { name: /Plan 0\/1|计划 0\/1/i })).toBeDefined();
    const rootTasksBtn = await screen.findByRole('button', { name: /Tasks 1\/1|任务 1\/1/i });
    fireEvent.click(rootTasksBtn);
    expect(await screen.findByText('Main agent build')).toBeDefined();
    expect(screen.queryByText('Subagent simulator sweep')).toBeNull();

    // Switch into subagent sub-1
    fireEvent.click(screen.getByRole('button', { name: /Subagents 1\/1|子代理 1\/1/i }));
    fireEvent.click(screen.getByRole('button', { name: /Benchmark Worker/i }));

    // Plan chip immediately reflects sub-1's own plan (1/2)
    const subPlanBtn = await screen.findByRole('button', { name: /Plan 1\/2|计划 1\/2/i });
    fireEvent.click(subPlanBtn);
    expect(await screen.findByText('Subagent step A')).toBeDefined();
    expect(screen.getByText('Subagent step B')).toBeDefined();
    expect(screen.queryByText('Root step 1')).toBeNull();

    // Tasks popover reflects sub-1's own background task & subscribes SSE tail to sub-1
    const subTasksBtn = await screen.findByRole('button', { name: /Tasks 1\/1|任务 1\/1/i });
    fireEvent.click(subTasksBtn);
    expect(await screen.findByText('Subagent simulator sweep')).toBeDefined();
    expect(screen.queryByText('Main agent build')).toBeNull();
    await vi.waitFor(() => {
      expect(subscribeTaskTails).toHaveBeenCalledWith('sub-1', ['task-sub-152'], expect.any(Function));
    });

    // Two-step kill targets sub-1, NOT root s1
    fireEvent.click(screen.getByRole('button', { name: /Kill/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm\?|确认终止\?/i }));
    await vi.waitFor(() => {
      expect(killTask).toHaveBeenCalledWith('sub-1', 'task-sub-152', 'python run_sweep.py');
    });

    // Return to main session: restores root plan (0/1) and root task
    fireEvent.click(screen.getByRole('button', { name: 's1' }));
    expect(await screen.findByRole('button', { name: /Plan 0\/1|计划 0\/1/i })).toBeDefined();
    fireEvent.click(await screen.findByRole('button', { name: /Tasks 1\/1|任务 1\/1/i }));
    expect(await screen.findByText('Main agent build')).toBeDefined();
    expect(screen.queryByText('Subagent simulator sweep')).toBeNull();
  });

  it('renders cached host subagents and tasks synchronously on switch and fetches runtime in parallel with history replay', () => {
    seedStore(['s1', 's2']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().ensureSession('s2');
    sessionStore.getState().setIsLoadingHistory('s2', true);

    setCachedSessionRuntime('s2', {
      subagents: [
        {
          sessionId: 'sub-cached',
          role: 'Cached Analyst',
          status: 'running',
          createdAt: '2026-12-27T10:00:00.000Z',
        },
      ],
      tasks: [
        {
          taskId: 'task-cached',
          summary: 'Cached build job',
          status: 'running',
        },
      ],
    });

    const getRuntime = vi.fn(
      () =>
        new Promise<{ subagents: never[]; tasks: never[] }>(() => {
          // Intentionally unresolved to assert synchronous frame-0 render from cache
        }),
    );
    const platform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      sessionInspector: { getRuntime },
    };

    const { rerender } = render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    rerender(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s2" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    // Cached host subagent and task chips render synchronously even while s2 history is still loading
    expect(screen.getByRole('button', { name: /Subagents 1\/1|子代理 1\/1/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /Tasks 1\/1|任务 1\/1/i })).toBeDefined();
    // Runtime refresh starts immediately in parallel instead of blocking on isLoadingHistory
    expect(getRuntime).toHaveBeenCalledWith('s2');
  });

  it('syncs acpStore activeSessionId to surviving pane when active split-pane session is removed', async () => {
    seedStore(['s1', 's2']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().ensureSession('s2');
    window.sessionStorage.setItem(
      'acp:split-panes',
      JSON.stringify({ panes: ['s1', 's2'], widths: [50, 50], activePane: 1 }),
    );
    acpStore.getState().setActiveSession('s2');

    const { rerender } = render(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId="s2" />
      </AcpContext.Provider>,
    );

    // Simulate deleting s2 from sidebar -> acpStore removes s2 and sets activeSessionId = null
    act(() => {
      acpStore.getState().removeSession('s2');
    });
    rerender(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId={null} />
      </AcpContext.Provider>,
    );

    await vi.waitFor(() => {
      expect(acpStore.getState().activeSessionId).toBe('s1');
    });
  });

  it('merges share button and shared count into a single adaptive header control', async () => {
    seedStore(['s1']);
    sessionStore.getState().ensureSession('s1');

    // Case 1: 0 existing shares -> clicking the single Share button directly enters/exits share mode
    const emptyPlatform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      shares: {
        create: vi.fn(),
        list: vi.fn(async () => []),
        remove: vi.fn(async () => true),
      },
    };

    const { unmount } = render(
      <PlatformContext.Provider value={emptyPlatform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const shareBtnZero = screen.getByRole('button', { name: /Share conversation|分享会话/i });
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-share-mode')).toBe('false');
    fireEvent.click(shareBtnZero);
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-share-mode')).toBe('true');
    // Clicking again while in share mode exits cleanly
    fireEvent.click(shareBtnZero);
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-share-mode')).toBe('false');
    unmount();

    // Case 2: >=1 existing shares -> no separate status-group chip; single button shows count and opens management popover
    const existingPlatform: Platform = {
      platform: 'web',
      os: 'linux',
      storage: () => ({
        getItem: async () => null,
        setItem: async () => {},
        removeItem: async () => {},
      }),
      shares: {
        create: vi.fn(),
        update: vi.fn(),
        list: vi.fn(async () => [
          {
            shareId: 'ShareBtnMerge12345678',
            sessionId: 's1',
            title: 'Benchmark Notes',
            showTitle: false,
            createdAt: '2026-12-29T09:00:00.000Z',
            messageCount: 3,
          },
        ]),
        remove: vi.fn(async () => true),
      },
    };

    render(
      <PlatformContext.Provider value={existingPlatform}>
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId="s1" />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const shareBtnWithCount = await screen.findByRole('button', {
      name: /Share conversation \(1 shared\)|分享会话（已分享 1 个）/i,
    });
    expect(shareBtnWithCount.textContent).toContain('1');
    // No separate "Shares 1" / "分享 1" status chip exists
    expect(screen.queryByRole('button', { name: /^(Shares 1|分享 1)$/i })).toBeNull();

    // Clicking opens the Shared Links popover instead of jumping straight into share mode,
    // and clicking the share item itself opens the public share page in a new tab
    fireEvent.click(shareBtnWithCount);
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-share-mode')).toBe('false');
    const shareItemLink = screen.getByRole('link', { name: /Benchmark Notes/ });
    expect(shareItemLink.getAttribute('href')).toContain('/share/ShareBtnMerge12345678');
    expect(shareItemLink.getAttribute('target')).toBe('_blank');
    expect(screen.getByText(/No title|无标题/i)).toBeDefined();

    // Clicking "New Share" inside the popover enters share mode, and clicking the header button exits it
    fireEvent.click(screen.getByRole('button', { name: /New Share|新建分享/i }));
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-share-mode')).toBe('true');
    fireEvent.click(shareBtnWithCount);
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-share-mode')).toBe('false');
  });

  it('keeps recently visited sessions and subagents mounted in per-pane Keep-Alive slots without moving DOM nodes', () => {
    seedStore(['s1', 's2', 's3', 's4', 's5', 's6', 's7']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().updateSubagent('s1', {
      sessionId: 'sub-1',
      title: 'Worker One',
      state: { state: 'idle' },
    });
    sessionStore.getState().ensureSession('sub-1');

    const { rerender, container } = render(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId="s1" />
      </AcpContext.Provider>,
    );

    const s1ChatNode = screen.getByTestId('acp-pane-chat');
    expect(s1ChatNode.getAttribute('data-session')).toBe('s1');

    // Drill into subagent: s1 stays mounted in a hidden inert slot while sub-1 becomes active
    fireEvent.click(screen.getByRole('button', { name: /Subagents 1|子代理 1/i }));
    fireEvent.click(screen.getByRole('button', { name: /Worker One/i }));
    expect(screen.getByTestId('acp-pane-chat').getAttribute('data-session')).toBe('sub-1');
    const hiddenS1 = screen.getByTestId('acp-pane-chat-hidden');
    expect(hiddenS1).toBe(s1ChatNode);
    const s1SlotWrapper = container.querySelector('[data-acp-keepalive-slot="s1"]') as HTMLElement;
    expect(s1SlotWrapper.getAttribute('aria-hidden')).toBe('true');
    expect(s1SlotWrapper.hasAttribute('inert')).toBe(true);

    // Return to s1: exact same DOM node is revealed without remounting
    fireEvent.click(screen.getByText('s1'));
    expect(screen.getByTestId('acp-pane-chat')).toBe(s1ChatNode);
    expect(s1SlotWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(s1SlotWrapper.hasAttribute('inert')).toBe(false);

    // Fill LRU pool to 6 slots (s1, sub-1, s2, s3, s4, s5), touch s1 to keep it hot,
    // then open s6: least-recently-used slot (sub-1) is evicted while surviving DOM order
    // stays intact so native scrollTop is never reset by DOM moves.
    const switchTo = (sid: SessionId) => {
      rerender(
        <AcpContext.Provider value={mockAcpContext}>
          <SessionPanes sessionId={sid} />
        </AcpContext.Provider>,
      );
    };
    switchTo('s2');
    switchTo('s3');
    switchTo('s4');
    switchTo('s5');
    switchTo('s1'); // refresh s1 recency
    const s2Node = container.querySelector('[data-acp-keepalive-slot="s2"]');
    const s3Node = container.querySelector('[data-acp-keepalive-slot="s3"]');
    const s4Node = container.querySelector('[data-acp-keepalive-slot="s4"]');
    const s5Node = container.querySelector('[data-acp-keepalive-slot="s5"]');

    switchTo('s6'); // capacity exceeded -> evicts sub-1 (oldest inactive)
    const slotKeys = Array.from(container.querySelectorAll('[data-acp-keepalive-slot]')).map(
      (el) => el.getAttribute('data-acp-keepalive-slot'),
    );
    expect(slotKeys).toEqual(['s1', 's2', 's3', 's4', 's5', 's6']);
    expect(container.querySelector('[data-acp-keepalive-slot="s1"]')).toBe(s1SlotWrapper);
    expect(container.querySelector('[data-acp-keepalive-slot="s2"]')).toBe(s2Node);
    expect(container.querySelector('[data-acp-keepalive-slot="s3"]')).toBe(s3Node);
    expect(container.querySelector('[data-acp-keepalive-slot="s4"]')).toBe(s4Node);
    expect(container.querySelector('[data-acp-keepalive-slot="s5"]')).toBe(s5Node);

    // Next new session evicts s2 (oldest after sub-1) while keeping s1 hot
    switchTo('s7');
    const slotKeysAfter7 = Array.from(container.querySelectorAll('[data-acp-keepalive-slot]')).map(
      (el) => el.getAttribute('data-acp-keepalive-slot'),
    );
    expect(slotKeysAfter7).toEqual(['s1', 's3', 's4', 's5', 's6', 's7']);
  });

  it('evicts inactive local draft sessions immediately while sharing one Keep-Alive slot for Quick Chat', () => {
    const draftId = 'draft:local-1';
    const qcSeg1 = 'qc-seg-1';
    const qcSeg2 = 'qc-seg-2';
    quickChatStore.setState({
      cwd: '/tmp/qc',
      segments: [{ sessionId: qcSeg1, createdAt: '2026-12-30T00:00:00.000Z' }],
      hydrated: true,
      clearing: false,
    });
    seedStore(['s1', draftId, qcSeg1, QUICK_CHAT_DRAFT_ID, qcSeg2]);

    const { rerender, container } = render(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId={draftId} />
      </AcpContext.Provider>,
    );
    expect(container.querySelector('[data-acp-keepalive-slot="draft:local-1"]')).not.toBeNull();

    // Switching away from a non-Quick-Chat draft evicts it immediately so empty drafts auto-discard
    rerender(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId="s1" />
      </AcpContext.Provider>,
    );
    expect(container.querySelector('[data-acp-keepalive-slot="draft:local-1"]')).toBeNull();

    // Switching to Quick Chat mounts a single 'quick-chat' slot shared across clear/materialize transitions
    rerender(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId={qcSeg1} />
      </AcpContext.Provider>,
    );
    const qcChatNode = screen.getByTestId('acp-pane-chat');
    expect(qcChatNode.getAttribute('data-session')).toBe(qcSeg1);
    expect(container.querySelector('[data-acp-keepalive-slot="quick-chat"]')).not.toBeNull();

    rerender(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId={QUICK_CHAT_DRAFT_ID} />
      </AcpContext.Provider>,
    );
    expect(screen.getByTestId('acp-pane-chat')).toBe(qcChatNode);
    expect(qcChatNode.getAttribute('data-session')).toBe(QUICK_CHAT_DRAFT_ID);

    act(() => {
      quickChatStore.setState({
        cwd: '/tmp/qc',
        segments: [
          { sessionId: qcSeg1, createdAt: '2026-12-30T00:00:00.000Z', clearedAt: '2026-12-30T01:00:00.000Z' },
          { sessionId: qcSeg2, createdAt: '2026-12-30T01:00:01.000Z' },
        ],
        hydrated: true,
        clearing: false,
      });
    });
    rerender(
      <AcpContext.Provider value={mockAcpContext}>
        <SessionPanes sessionId={qcSeg2} />
      </AcpContext.Provider>,
    );
    expect(screen.getByTestId('acp-pane-chat')).toBe(qcChatNode);
    expect(qcChatNode.getAttribute('data-session')).toBe(qcSeg2);

    // Deleting a cached inactive session prunes its Keep-Alive slot cleanly
    act(() => {
      acpStore.getState().removeSession('s1');
    });
    expect(container.querySelector('[data-acp-keepalive-slot="s1"]')).toBeNull();

    quickChatStore.getState().__resetForTests();
  });

  it('maintains independent Keep-Alive pools across split panes', () => {
    sessionStore.setState({ sessions: new Map() });
    seedStore(['s1', 's2', 's3']);
    sessionStore.getState().ensureSession('s1');
    sessionStore.getState().updateSubagent('s1', {
      sessionId: 'sub-pane0',
      title: 'Pane0 Sub',
      state: { state: 'idle' },
    });
    sessionStore.getState().ensureSession('sub-pane0');

    const root = mount('s1');
    dropAt(root, 's2', 995); // two panes: pane-0 (s1), pane-1 (s2)
    expect(paneSessions()).toEqual(['s1', 's2']);

    // Drill into a subagent only inside pane-0 while pane-1 stays on s2
    fireEvent.click(screen.getByRole('button', { name: /Subagents 1|子代理 1/i }));
    fireEvent.click(screen.getByRole('button', { name: /Pane0 Sub/i }));

    // Active visible slots: pane-0 shows sub-pane0, pane-1 still shows s2
    expect(paneSessions()).toEqual(['sub-pane0', 's2']);
    // Only pane-0 has a hidden Keep-Alive slot (s1); pane-1 has no hidden slots
    const hiddenChats = screen.getAllByTestId('acp-pane-chat-hidden');
    expect(hiddenChats).toHaveLength(1);
    expect(hiddenChats[0].getAttribute('data-session')).toBe('s1');
    expect(hiddenChats[0].getAttribute('data-pane')).not.toBe(
      screen.getAllByTestId('acp-pane-chat')[1].getAttribute('data-pane'),
    );
  });
});
