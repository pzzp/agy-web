import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { acpStore, sessionStore } from '@acp-components/core';
import type { AcpClient, SessionConfigOption } from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import { SettingsContext } from '../../context/SettingsContext';
import {
  PlatformContext,
  type HostQuickChatState,
  type Platform,
  type PlatformQuickChat,
} from '../../context/PlatformContext';
import { I18nProvider } from '../../i18n';
import {
  QUICK_CHAT_DRAFT_ID,
  ensureQuickChatDraft,
  performClearQuickChatContext,
  quickChatStore,
} from '../../hooks/useQuickChat';
import { useSessionNotifications } from '../../hooks/useSessionNotifications';
import { __resetDraftSessionsForTests } from '../../utils/draftSessions';
import { PlatformWorkspacesAuto } from '../platform/PlatformWorkspacesAuto';
import { Sidebar } from '../sidebar/Sidebar';
import { SessionPanes } from '../session-view/SessionPanes';
import { ChatView } from './ChatView';

function makePlatform(overrides?: Partial<Platform>): Platform {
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
    ...overrides,
  };
}

function makeAcpContext(client: AcpClient | null = null) {
  return {
    getClient: (agentId: string) => (agentId === 'agy' ? client : null),
    agents: [],
    addAgent: vi.fn(async () => {}),
    removeAgent: vi.fn(async () => {}),
    reconnectAgent: vi.fn(async () => {}),
    builtinAgentIds: new Set<string>(),
    isReady: true,
  };
}

function seedSegmentMessages(sessionId: string, userText: string, agentText: string) {
  sessionStore.getState().ensureSession(sessionId);
  sessionStore.getState().addMessage(sessionId, {
    id: `${sessionId}-u1`,
    role: 'user',
    timestamp: 1000,
    parts: [{ type: 'content', content: [{ type: 'text', text: userText }] }],
  });
  sessionStore.getState().addMessage(sessionId, {
    id: `${sessionId}-a1`,
    role: 'agent',
    timestamp: 2000,
    parts: [{ type: 'content', content: [{ type: 'text', text: agentText }] }],
  });
}

function NotificationProbe() {
  useSessionNotifications();
  return null;
}

describe('Quick Chat end-to-end behavior', () => {
  const QC_DIR = '/tmp/agy-web-config/quick-chat';
  const PROJECT_DIR = '/tmp/project-alpha';

  beforeEach(() => {
    try {
      window.localStorage?.removeItem?.('acp:quick-chat');
      window.sessionStorage?.clear?.();
    } catch {
      // Ignore storage shim differences in test runner
    }
    document.title = 'AGY Web';
    quickChatStore.getState().__resetForTests();
    __resetDraftSessionsForTests();
    acpStore.setState({
      agents: new Map([
        [
          'agy',
          {
            id: 'agy',
            name: 'Antigravity',
            status: 'connected',
            agentInfo: null,
            authMethods: [],
            capabilities: {},
            configOptions: [],
            availableCommands: [],
          },
        ],
      ]),
      workspaces: new Map(),
      activeSessionId: null,
    });
    sessionStore.setState({ sessions: new Map() });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('places Quick Chat in Sidebar top nav outside workspaces, hides internal segments, and sets clean document title', async () => {
    const qcState: HostQuickChatState = {
      version: 1,
      cwd: QC_DIR,
      segments: [
        { sessionId: 'qc-seg-1', createdAt: '2026-12-29T08:00:00Z', clearedAt: '2026-12-29T09:00:00Z' },
        { sessionId: 'qc-seg-2', createdAt: '2026-12-29T09:05:00Z' },
      ],
    };
    const quickChatAdapter: PlatformQuickChat = {
      load: vi.fn(async () => qcState),
      appendSegment: vi.fn(async () => qcState),
      clear: vi.fn(async () => qcState),
    };
    quickChatStore.getState().setStateFromHost(qcState);

    acpStore.getState().addWorkspace(PROJECT_DIR);
    acpStore.getState().addSession({
      id: 'normal-sess-1',
      cwd: PROJECT_DIR,
      agentId: 'agy',
      title: 'Regular Project Task',
      loaded: true,
    });
    acpStore.getState().addWorkspace(QC_DIR, { internal: true });
    acpStore.getState().addSession({
      id: 'qc-seg-1',
      cwd: QC_DIR,
      agentId: 'agy',
      title: 'Secret Scratch Turn 1',
      loaded: true,
    });
    acpStore.getState().addSession({
      id: 'qc-seg-2',
      cwd: QC_DIR,
      agentId: 'agy',
      title: 'Secret Scratch Turn 2',
      loaded: true,
    });
    ensureQuickChatDraft(QC_DIR, 'agy');
    acpStore.getState().setActiveSession(QUICK_CHAT_DRAFT_ID);

    const onSelectSession = vi.fn();
    render(
      <PlatformContext.Provider value={makePlatform({ quickChat: quickChatAdapter })}>
        <I18nProvider defaultLocale="en-US">
          <SettingsContext.Provider value={{ theme: 'dark', setTheme: vi.fn() }}>
            <AcpContext.Provider value={makeAcpContext()}>
              <NotificationProbe />
              <Sidebar
                activeView="sessions"
                onActiveViewChange={vi.fn()}
                navItems={[{ id: 'new-session', label: 'New Session' }]}
                onSelectSession={onSelectSession}
              />
            </AcpContext.Provider>
          </SettingsContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    // Document title uses Quick Chat label rather than internal draft id
    expect(document.title).toContain('Quick Chat');
    expect(document.title).not.toContain('draft:');

    // Quick Chat entry is in the top navigation outside the workspaces listbox
    const quickChatBtn = screen.getByRole('button', { name: /Quick Chat/i });
    const sessionsListbox = screen.getByRole('listbox');
    expect(quickChatBtn).toBeTruthy();
    expect(sessionsListbox.contains(quickChatBtn)).toBe(false);

    // Normal workspace and session remain visible
    expect(screen.getByText('project-alpha')).toBeTruthy();
    expect(screen.getByText('Regular Project Task')).toBeTruthy();

    // Quick Chat's internal directory and underlying segment titles are hidden
    expect(screen.queryByText('quick-chat')).toBeNull();
    expect(screen.queryByText('Secret Scratch Turn 1')).toBeNull();
    expect(screen.queryByText('Secret Scratch Turn 2')).toBeNull();

    // Clicking Quick Chat refreshes from server and opens the active unsealed segment
    fireEvent.click(quickChatBtn);
    await waitFor(() => {
      expect(onSelectSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'qc-seg-2' }),
      );
    });
  });

  it('clears context via SessionPanes header, inherits model config on next send, and persists new segment before prompt', async () => {
    const callOrder: string[] = [];
    const newSessionSpy = vi.fn(
      async (cwd: string, _mcpServers?: unknown, _meta?: Record<string, unknown>) => {
        callOrder.push(`newSession:${cwd}`);
        return { sessionId: 'qc-fresh-2', configOptions: [] };
      },
    );
    const setConfigOptionSpy = vi.fn(async (sid: string, configId: string, value: string | boolean) => {
      callOrder.push(`setConfig:${sid}:${configId}=${String(value)}`);
      return { configOptions: [] };
    });
    const promptSpy = vi.fn(async (sid: string) => {
      callOrder.push(`prompt:${sid}`);
      return { stopReason: 'end_turn' as const };
    });
    const mockClient = {
      protocolVersion: 1,
      capabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
      newSession: newSessionSpy,
      setSessionConfigOption: setConfigOptionSpy,
      prompt: promptSpy,
      cancel: vi.fn(async () => {}),
    } as unknown as AcpClient;

    let serverState: HostQuickChatState = {
      version: 1,
      cwd: QC_DIR,
      indexFilePath: '/tmp/agy-web-config/quick-chat.json',
      segments: [
        {
          sessionId: 'qc-old',
          createdAt: '2026-12-28T10:00:00Z',
          clearedAt: '2026-12-28T11:00:00Z',
          summary: 'Older question from yesterday',
          turnCount: 1,
        },
        { sessionId: 'qc-cur', createdAt: '2026-12-29T10:00:00Z' },
      ],
    };
    const quickChatAdapter: PlatformQuickChat = {
      load: vi.fn(async () => serverState),
      appendSegment: vi.fn(async (sid) => {
        callOrder.push(`appendSegment:${sid}`);
        serverState = {
          ...serverState,
          segments: [...serverState.segments, { sessionId: sid, createdAt: '2026-12-29T10:30:00Z' }],
        };
        return serverState;
      }),
      clear: vi.fn(async () => {
        callOrder.push('clear');
        serverState = {
          ...serverState,
          segments: serverState.segments.map((s, idx) =>
            idx === serverState.segments.length - 1
              ? {
                  ...s,
                  clearedAt: '2026-12-29T10:15:00Z',
                  summary: 'Current question today',
                  turnCount: 1,
                }
              : s,
          ),
        };
        return serverState;
      }),
    };

    quickChatStore.getState().setStateFromHost(serverState);
    acpStore.getState().addWorkspace(QC_DIR, { internal: true });
    acpStore.getState().addSession({ id: 'qc-old', cwd: QC_DIR, agentId: 'agy', loaded: true });
    acpStore.getState().addSession({ id: 'qc-cur', cwd: QC_DIR, agentId: 'agy', loaded: true });
    acpStore.getState().setActiveSession('qc-cur');

    seedSegmentMessages('qc-old', 'Older question from yesterday', 'Older answer from yesterday');
    seedSegmentMessages('qc-cur', 'Current question today', 'Current answer today');

    const configOpts: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: 'gemini-pro',
        options: [{ value: 'gemini-pro', name: 'Gemini Pro' }],
      },
    ];
    sessionStore.getState().setConfigOptions('qc-cur', configOpts);

    function Harness() {
      const activeSid = acpStore.getState().activeSessionId;
      const [sid, setSid] = React.useState(activeSid);
      React.useEffect(() => acpStore.subscribe((s) => setSid(s.activeSessionId)), []);
      return <SessionPanes sessionId={sid} />;
    }

    render(
      <PlatformContext.Provider value={makePlatform({ quickChat: quickChatAdapter })}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext(mockClient)}>
            <Harness />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    // Header shows "Quick Chat", fixed cwd footer is hidden, previous sealed segment + divider auto-render
    expect(screen.getByText('Quick Chat')).toBeTruthy();
    expect(screen.queryByText(QC_DIR)).toBeNull();
    await waitFor(() => {
      expect(screen.getByText('Older question from yesterday')).toBeTruthy();
      expect(screen.getByText('Current question today')).toBeTruthy();
      expect(screen.getByRole('separator', { name: /Context cleared/i })).toBeTruthy();
    });

    // Click Clear Context button in SessionPanes header
    const clearBtn = screen.getByRole('button', { name: /Clear context/i });
    expect((clearBtn as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      fireEvent.click(clearBtn);
    });

    await waitFor(() => {
      expect(acpStore.getState().activeSessionId).toBe(QUICK_CHAT_DRAFT_ID);
      expect(screen.getAllByRole('separator', { name: /Context cleared/i }).length).toBe(2);
    });
    expect((screen.getByRole('button', { name: /Clear context/i }) as HTMLButtonElement).disabled).toBe(true);

    // Send a new message in the fresh context -> creates new session, inherits model, persists segment, sends prompt
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Fresh task after clear' } });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    });

    await waitFor(() => {
      expect(promptSpy).toHaveBeenCalledTimes(1);
    });

    expect(acpStore.getState().activeSessionId).toBe('qc-fresh-2');
    expect(callOrder).toEqual([
      'clear',
      `newSession:${QC_DIR}`,
      'setConfig:qc-fresh-2:model=gemini-pro',
      'appendSegment:qc-fresh-2',
      'prompt:qc-fresh-2',
    ]);
    // Verify new Quick Chat segment receives reverse-chronological prior segment guide in systemPrompt.append
    const newSessionMeta = newSessionSpy.mock.calls[0]?.[2] as
      | { antigravity?: { systemPrompt?: { append?: string } } }
      | undefined;
    const appendedPrompt = newSessionMeta?.antigravity?.systemPrompt?.append ?? '';
    expect(appendedPrompt).toContain('/tmp/agy-web-config/quick-chat.json');
    expect(appendedPrompt).toContain('Current question today');
    expect(appendedPrompt).toContain('Older question from yesterday');
    expect(appendedPrompt.indexOf('qc-cur')).toBeLessThan(appendedPrompt.indexOf('qc-old'));
    // Historical messages and both clear dividers remain continuously visible
    expect(screen.getByText('Older question from yesterday')).toBeTruthy();
    expect(screen.getByText('Current question today')).toBeTruthy();
    expect(screen.getAllByRole('separator', { name: /Context cleared/i }).length).toBe(2);
  });

  it('rolls back and blocks prompt send if host quick-chat segment persistence fails', async () => {
    const promptSpy = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const mockClient = {
      protocolVersion: 1,
      capabilities: {},
      newSession: vi.fn(async () => ({ sessionId: 'qc-failed-persist', configOptions: [] })),
      prompt: promptSpy,
      cancel: vi.fn(async () => {}),
    } as unknown as AcpClient;

    const initialState: HostQuickChatState = {
      version: 1,
      cwd: QC_DIR,
      segments: [
        { sessionId: 'qc-prev', createdAt: '2026-12-29T08:00:00Z', clearedAt: '2026-12-29T09:00:00Z' },
      ],
    };
    const quickChatAdapter: PlatformQuickChat = {
      load: vi.fn(async () => initialState),
      appendSegment: vi.fn(async () => {
        throw new Error('Disk full');
      }),
      clear: vi.fn(async () => initialState),
    };

    quickChatStore.getState().setStateFromHost(initialState);
    ensureQuickChatDraft(QC_DIR, 'agy');
    acpStore.getState().setActiveSession(QUICK_CHAT_DRAFT_ID);

    render(
      <PlatformContext.Provider value={makePlatform({ quickChat: quickChatAdapter })}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext(mockClient)}>
            <ChatView sessionId={QUICK_CHAT_DRAFT_ID} showHeader={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Must not become orphan' } });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    });

    await waitFor(() => {
      expect(quickChatAdapter.appendSegment).toHaveBeenCalledWith('qc-failed-persist');
    });
    expect(promptSpy).not.toHaveBeenCalled();
    expect(acpStore.getState().activeSessionId).toBe(QUICK_CHAT_DRAFT_ID);
    expect(quickChatStore.getState().segments.map((s) => s.sessionId)).toEqual(['qc-prev']);
    expect(acpStore.getState().workspaces.get(QC_DIR)?.sessions.has('qc-failed-persist')).toBe(false);
  });

  it('clears Quick Chat context via /clear slash command in the composer', async () => {
    let serverState: HostQuickChatState = {
      version: 1,
      cwd: QC_DIR,
      segments: [{ sessionId: 'qc-cmd', createdAt: '2026-12-29T10:00:00Z' }],
    };
    const quickChatAdapter: PlatformQuickChat = {
      load: vi.fn(async () => serverState),
      appendSegment: vi.fn(async () => serverState),
      clear: vi.fn(async () => {
        serverState = {
          ...serverState,
          segments: [{ ...serverState.segments[0], clearedAt: '2026-12-29T10:20:00Z' }],
        };
        return serverState;
      }),
    };

    quickChatStore.getState().setStateFromHost(serverState);
    acpStore.getState().addWorkspace(QC_DIR, { internal: true });
    acpStore.getState().addSession({ id: 'qc-cmd', cwd: QC_DIR, agentId: 'agy', loaded: true });
    acpStore.getState().setActiveSession('qc-cmd');
    seedSegmentMessages('qc-cmd', 'Quick question', 'Quick answer');

    render(
      <PlatformContext.Provider value={makePlatform({ quickChat: quickChatAdapter })}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView sessionId="qc-cmd" showHeader={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    fireEvent.change(textarea, { target: { value: '/clear' } });
    fireEvent.keyDown(textarea, { key: 'Escape', code: 'Escape' });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    });

    await waitFor(() => {
      expect(quickChatAdapter.clear).toHaveBeenCalledTimes(1);
      expect(acpStore.getState().activeSessionId).toBe(QUICK_CHAT_DRAFT_ID);
    });
  });

  it('loads multiple older sealed segments progressively and does not cascade all segments when offline', async () => {
    const qcState: HostQuickChatState = {
      version: 1,
      cwd: QC_DIR,
      segments: [
        { sessionId: 'qc-s0', createdAt: '2026-12-27T08:00:00Z', clearedAt: '2026-12-27T09:00:00Z' },
        { sessionId: 'qc-s1', createdAt: '2026-12-28T08:00:00Z', clearedAt: '2026-12-28T09:00:00Z' },
        { sessionId: 'qc-s2', createdAt: '2026-12-29T08:00:00Z', clearedAt: '2026-12-29T09:00:00Z' },
        { sessionId: 'qc-s3', createdAt: '2026-12-29T10:00:00Z' },
      ],
    };
    quickChatStore.getState().setStateFromHost(qcState);
    acpStore.getState().addWorkspace(QC_DIR, { internal: true });
    acpStore.getState().addSession({ id: 'qc-s3', cwd: QC_DIR, agentId: 'agy', loaded: true });
    acpStore.getState().setActiveSession('qc-s3');

    // Leave qc-s1 uncached while offline to verify single-step behavior without cascading to qc-s0
    acpStore.getState().updateAgent('agy', { status: 'disconnected' });
    seedSegmentMessages('qc-s0', 'Segment zero prompt', 'Segment zero reply');
    seedSegmentMessages('qc-s2', 'Segment two prompt', 'Segment two reply');
    seedSegmentMessages('qc-s3', 'Segment three prompt', 'Segment three reply');

    render(
      <PlatformContext.Provider value={makePlatform()}>
        <I18nProvider defaultLocale="en-US">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView sessionId="qc-s3" showHeader={true} />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Segment two prompt')).toBeTruthy();
      expect(screen.getByText('Segment three prompt')).toBeTruthy();
    });
    expect(screen.queryByText('Segment zero prompt')).toBeNull();

    // First click while offline steps only onto qc-s1 (even though qc-s1 has 0 cached messages)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Load earlier history/i }));
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Load earlier history/i })).toBeTruthy();
    });
    expect(screen.queryByText('Segment zero prompt')).toBeNull();

    // Second click loads qc-s0 and exhausts history
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Load earlier history/i }));
    });
    await waitFor(() => {
      expect(screen.getByText('Segment zero prompt')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: /Load earlier history/i })).toBeNull();
  });

  it('PlatformWorkspacesAuto never persists internal Quick Chat workspace directory', async () => {
    const savedPayloads: string[] = [];
    const platform = makePlatform({
      storage: () => ({
        getItem: async () => JSON.stringify([PROJECT_DIR]),
        getItemSync: () => JSON.stringify([PROJECT_DIR]),
        setItem: async (_k, value) => {
          savedPayloads.push(value);
        },
        removeItem: async () => {},
      }),
    });

    quickChatStore.getState().setStateFromHost({
      version: 1,
      cwd: QC_DIR,
      segments: [],
    });

    render(
      <PlatformContext.Provider value={platform}>
        <PlatformWorkspacesAuto />
      </PlatformContext.Provider>,
    );

    await waitFor(() => {
      expect(acpStore.getState().workspaces.has(PROJECT_DIR)).toBe(true);
    });

    act(() => {
      ensureQuickChatDraft(QC_DIR, 'agy');
    });
    expect(acpStore.getState().workspaces.get(QC_DIR)?.internal).toBe(true);

    act(() => {
      acpStore.getState().addWorkspace('/tmp/project-beta');
    });

    await waitFor(() => {
      expect(savedPayloads.length).toBeGreaterThan(0);
    });
    const latestSaved = JSON.parse(savedPayloads[savedPayloads.length - 1]) as string[];
    expect(latestSaved).toContain(PROJECT_DIR);
    expect(latestSaved).toContain('/tmp/project-beta');
    expect(latestSaved).not.toContain(QC_DIR);
  });

  it('refuses performClearQuickChatContext while active Quick Chat segment is streaming', async () => {
    const clearMock = vi.fn(async () => ({
      version: 1 as const,
      cwd: QC_DIR,
      segments: [{ sessionId: 'qc-busy', createdAt: '2026-12-29T10:00:00Z', clearedAt: '2026-12-29T10:01:00Z' }],
    }));
    quickChatStore.getState().setStateFromHost({
      version: 1,
      cwd: QC_DIR,
      segments: [{ sessionId: 'qc-busy', createdAt: '2026-12-29T10:00:00Z' }],
    });
    acpStore.getState().addWorkspace(QC_DIR, { internal: true });
    acpStore.getState().addSession({ id: 'qc-busy', cwd: QC_DIR, agentId: 'agy', loaded: true });
    sessionStore.getState().ensureSession('qc-busy');
    sessionStore.getState().setForegroundActivity('qc-busy', { state: 'running' });

    const res = await performClearQuickChatContext('qc-busy', {
      load: vi.fn(),
      appendSegment: vi.fn(),
      clear: clearMock,
    });
    expect(res).toBeNull();
    expect(clearMock).not.toHaveBeenCalled();
  });
});
