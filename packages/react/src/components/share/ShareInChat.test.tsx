import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { acpStore, sessionStore } from '@acp-components/core';
import { AcpContext } from '../../context/AcpContext';
import {
  PlatformContext,
  type HostSessionShareSnapshot,
  type HostSessionShareSummary,
  type Platform,
} from '../../context/PlatformContext';
import { I18nProvider } from '../../i18n';
import { ChatView } from '../chat-view/ChatView';
import { ShareViewer } from './ShareViewer';

vi.mock('react-virtuoso', () => ({
  Virtuoso: ({
    data,
    itemContent,
    firstItemIndex = 0,
  }: {
    data: unknown[];
    itemContent: (index: number, item: unknown) => React.ReactNode;
    firstItemIndex?: number;
  }) => (
    <div data-testid="mock-virtuoso">
      {data.map((item, idx) => (
        <div key={idx}>{itemContent(firstItemIndex + idx, item)}</div>
      ))}
    </div>
  ),
}));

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
    system: { getLocale: () => 'zh-CN' },
    ...overrides,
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

describe('In-chat share selection & ShareViewer', () => {
  beforeEach(() => {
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
    vi.restoreAllMocks();
  });

  it('shows per-block checkboxes in ChatView, defaults Select All to user+output only, and lets users opt into specific tool calls', async () => {
    const sid = 'sess-inchat-1';
    sessionStore.getState().ensureSession(sid);
    sessionStore.getState().addMessage(sid, {
      id: 'u1',
      role: 'user',
      timestamp: 1000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Summarize the fix' }] }],
    });
    sessionStore.getState().addMessage(sid, {
      id: 'a1',
      role: 'agent',
      timestamp: 2000,
      parts: [
        { type: 'thought', thought: [{ type: 'text', text: 'Private chain of thought' }] },
        {
          type: 'tool_calls',
          toolCalls: [{ toolCallId: 'tc1', title: 'Read src/app.ts', status: 'completed' }],
        },
        {
          type: 'content',
          content: [{ type: 'text', text: 'Fixed [app.ts](file:///root/work/src/app.ts#L9).' }],
        },
      ],
    });

    const createdSummary: HostSessionShareSummary = {
      shareId: 'ShareInChat1234567890',
      sessionId: sid,
      title: 'Fix summary',
      createdAt: '2026-12-28T03:00:00.000Z',
      messageCount: 2,
    };
    const createMock = vi.fn(async () => createdSummary);
    const listMock = vi.fn(async () => []);
    const removeMock = vi.fn(async () => true);
    const onExit = vi.fn();

    const platform = makePlatform({
      shares: {
        create: createMock,
        list: listMock,
        remove: removeMock,
      },
    });

    render(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView
              sessionId={sid}
              showHeader={false}
              showRuntimeBars={false}
              shareMode={true}
              onExitShareMode={onExit}
            />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    await waitFor(() => expect(listMock).toHaveBeenCalledWith(sid));

    // Every rendered block (user input, thinking, tool call group, model output) gets its own checkbox
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(4);

    // Default Select All: user input (checked), thinking (unchecked), tools (unchecked), output (checked)
    expect(checkboxes[0].getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[1].getAttribute('aria-checked')).toBe('false');
    expect(checkboxes[2].getAttribute('aria-checked')).toBe('false');
    expect(checkboxes[3].getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('已选 2 项')).toBeTruthy();

    // User manually ticks the tool call block right in the conversation
    fireEvent.click(checkboxes[2]);
    expect(checkboxes[2].getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('已选 3 项')).toBeTruthy();

    // Clicking "全选" restores default selection (user + model outputs, skipping thinking & tools)
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(checkboxes[0].getAttribute('aria-checked')).toBe('true');
    expect(checkboxes[1].getAttribute('aria-checked')).toBe('false');
    expect(checkboxes[2].getAttribute('aria-checked')).toBe('false');
    expect(checkboxes[3].getAttribute('aria-checked')).toBe('true');

    // Tick the tool call block again before generating the snapshot
    fireEvent.click(checkboxes[2]);
    expect(screen.getByText('已选 3 项')).toBeTruthy();

    // Generate read-only share link from the bottom bar
    const titleInput = screen.getByLabelText('分享标题');
    fireEvent.change(titleInput, { target: { value: 'Fix summary' } });
    fireEvent.click(screen.getByRole('button', { name: /生成分享链接/ }));

    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock).toHaveBeenCalledWith({
      sessionId: sid,
      title: 'Fix summary',
      showTitle: true,
      messages: [
        { id: 'user:u1', role: 'user', text: 'Summarize the fix' },
        {
          id: 'tg-a1-1',
          role: 'assistant',
          text: 'Fixed `app.ts:9`.',
          toolSummaries: [{ title: 'Read src/app.ts', status: 'completed' }],
        },
      ],
      selectedBlockIds: ['user:u1', 'tg-a1-1', 'part:a1-2'],
    });

    // Public read-only URL appears inline in the bottom bar as a directly clickable link
    const urlLink = (await screen.findByRole('link', { name: '分享链接' })) as HTMLAnchorElement;
    expect(urlLink.getAttribute('href')).toContain('/share/ShareInChat1234567890');
    expect(urlLink.getAttribute('target')).toBe('_blank');

    // Existing shares popover lists the newly created share as a clickable link and supports revoking it
    fireEvent.click(screen.getByRole('button', { name: /已分享 \(1\)/ }));
    expect(screen.getByText('已生成的只读分享')).toBeTruthy();
    const existingItemLink = screen.getByRole('link', { name: /Fix summary/ }) as HTMLAnchorElement;
    expect(existingItemLink.getAttribute('href')).toContain('/share/ShareInChat1234567890');
    expect(existingItemLink.getAttribute('target')).toBe('_blank');
    fireEvent.click(screen.getByRole('button', { name: '撤销分享' }));
    await waitFor(() => expect(removeMock).toHaveBeenCalledWith('ShareInChat1234567890'));
  });

  it('renders a standalone read-only snapshot in ShareViewer without requiring auth', () => {
    const snapshot: HostSessionShareSnapshot = {
      version: 1,
      shareId: 'ShareViewerTest123456',
      title: 'Architecture Review',
      createdAt: '2026-12-28T03:10:00.000Z',
      messageCount: 2,
      messages: [
        { id: 'user:u1', role: 'user', text: 'Explain the routing layer.' },
        { id: 'part:a1-0', role: 'assistant', text: 'Routes live in `index.ts:10`.' },
      ],
    };

    render(<ShareViewer shareId={snapshot.shareId} initialSnapshot={snapshot} />);

    expect(screen.getByText('Architecture Review')).toBeTruthy();
    expect(screen.getByText('Explain the routing layer.')).toBeTruthy();
    expect(screen.getByText(/index\.ts:10/)).toBeTruthy();
    expect(document.title).toBe('Architecture Review');
    expect(screen.queryByText(/AGY Web|锁定消息|静态快照|只读快照|locked message|Static snapshot|Read-only Snapshot/i)).toBeNull();

    const downloadLink = screen.getByRole('link', { name: /下载 Markdown|Download \.md/i });
    expect(downloadLink.getAttribute('href')).toBe(`./${snapshot.shareId}.md?download=1`);
    expect(downloadLink.getAttribute('download')).toBe('Architecture Review.md');
  });

  it('supports sharing a subagent transcript and updating an existing share in place with restored selections', async () => {
    const subSid = 'subagent-sess-42';
    sessionStore.getState().ensureSession(subSid);
    sessionStore.getState().addMessage(subSid, {
      id: 'u1',
      role: 'user',
      timestamp: 1000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Analyze scheduling latency' }] }],
    });
    sessionStore.getState().addMessage(subSid, {
      id: 'a1',
      role: 'agent',
      timestamp: 2000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Initial latency breakdown.' }] }],
    });
    sessionStore.getState().addMessage(subSid, {
      id: 'u2',
      role: 'user',
      timestamp: 3000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Explain the stall in detail' }] }],
    });
    sessionStore.getState().addMessage(subSid, {
      id: 'a2',
      role: 'agent',
      timestamp: 4000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Detailed stall root cause.' }] }],
    });

    const existingId = 'SubShareUpdate12345678';
    const getMock = vi.fn(async () => ({
      version: 1 as const,
      shareId: existingId,
      sessionId: subSid,
      title: 'Latency Report',
      createdAt: '2026-12-28T03:00:00.000Z',
      messageCount: 2,
      messages: [
        { id: 'user:u1', role: 'user' as const, text: 'Analyze scheduling latency' },
        { id: 'part:a1-0', role: 'assistant' as const, text: 'Initial latency breakdown.' },
      ],
      selectedBlockIds: ['user:u1', 'part:a1-0'],
    }));
    const updateMock = vi.fn(async () => ({
      shareId: existingId,
      sessionId: subSid,
      title: 'Latency Report',
      createdAt: '2026-12-28T03:00:00.000Z',
      updatedAt: '2026-12-28T04:00:00.000Z',
      messageCount: 3,
    }));
    const listMock = vi.fn(async () => [
      {
        shareId: existingId,
        sessionId: subSid,
        title: 'Latency Report',
        createdAt: '2026-12-28T03:00:00.000Z',
        messageCount: 2,
      },
    ]);

    const platform = makePlatform({
      shares: {
        create: vi.fn(),
        get: getMock,
        update: updateMock,
        list: listMock,
        remove: vi.fn(async () => true),
      },
    });

    render(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView
              sessionId={subSid}
              sessionTitleOverride="Codebase Researcher"
              isSubagent={true}
              showHeader={false}
              showRuntimeBars={false}
              shareMode={true}
              editingShareId={existingId}
            />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    await waitFor(() => expect(getMock).toHaveBeenCalledWith(existingId));

    // Previous selection (u1 + a1) is restored, while follow-up round (u2 + a2) starts unchecked
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(4);
    await waitFor(() => {
      expect(checkboxes[0].getAttribute('aria-checked')).toBe('true');
      expect(checkboxes[1].getAttribute('aria-checked')).toBe('true');
      expect(checkboxes[2].getAttribute('aria-checked')).toBe('false');
      expect(checkboxes[3].getAttribute('aria-checked')).toBe('false');
    });

    // User ticks the new clarification output (a2) and updates the existing share in place
    fireEvent.click(checkboxes[3]);
    fireEvent.click(screen.getByRole('button', { name: /更新分享/ }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenCalledWith(existingId, {
      title: 'Latency Report',
      showTitle: true,
      messages: [
        { id: 'user:u1', role: 'user', text: 'Analyze scheduling latency' },
        {
          id: 'part:a1-0',
          role: 'assistant',
          text: 'Initial latency breakdown.\n\nDetailed stall root cause.',
        },
      ],
      selectedBlockIds: ['user:u1', 'part:a1-0', 'part:a2-0'],
    });
    expect(await screen.findByText('分享链接已更新')).toBeTruthy();
  });

  it('splits an assistant message at a paragraph boundary, shares only the selected slice, and supports merging back', async () => {
    const sid = 'sess-split-share-1';
    const rawReport = [
      'Internal explanation for you.',
      '',
      '---',
      '',
      '下面是可直接发给维护者的版本：',
      '',
      '# DeepGEMM Guide',
      '',
      'Use `-I<xcuda>/include` directly.',
    ].join('\n');

    sessionStore.getState().ensureSession(sid);
    sessionStore.getState().addMessage(sid, {
      id: 'u1',
      role: 'user',
      timestamp: 1000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Draft a report' }] }],
    });
    sessionStore.getState().addMessage(sid, {
      id: 'a1',
      role: 'agent',
      timestamp: 2000,
      parts: [{ type: 'content', content: [{ type: 'text', text: rawReport }] }],
    });

    const createMock = vi.fn(async (input) => ({
      shareId: 'SplitShareId1234567890',
      sessionId: input.sessionId,
      title: input.title,
      createdAt: '2026-12-29T06:00:00.000Z',
      messageCount: input.messages.length,
    }));

    const platform = makePlatform({
      shares: {
        create: createMock,
        list: vi.fn(async () => []),
        remove: vi.fn(async () => true),
      },
    });

    render(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView
              sessionId={sid}
              showHeader={false}
              showRuntimeBars={false}
              shareMode={true}
            />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    // Before splitting: 2 checkboxes (1 user + 1 assistant)
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);

    // Split right above "# DeepGEMM Guide" (the 3rd seam: after intro, after ---, after 下面是...)
    const splitButtons = screen.getAllByRole('button', { name: /在此处拆分/ });
    expect(splitButtons.length).toBeGreaterThanOrEqual(3);
    fireEvent.click(splitButtons[2]);

    // Now there are 3 checkboxes (user + upper assistant + lower assistant) and a Merge button
    const checkboxesAfterSplit = screen.getAllByRole('checkbox');
    expect(checkboxesAfterSplit).toHaveLength(3);
    expect(screen.getByRole('button', { name: /合并/ })).toBeTruthy();

    // Uncheck user message and upper intro slice, keeping only the lower report slice
    fireEvent.click(checkboxesAfterSplit[0]);
    fireEvent.click(checkboxesAfterSplit[1]);

    fireEvent.click(screen.getByRole('button', { name: /生成分享链接/ }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));

    const payload = createMock.mock.calls[0][0];
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0].text).toBe('# DeepGEMM Guide\n\nUse `-I<xcuda>/include` directly.');
    expect(payload.messages[0].text).not.toContain('Internal explanation');
    expect(payload.selectedBlockIds).toHaveLength(1);
    expect(payload.selectedBlockIds[0]).toMatch(/^part:a1-0@\d+-\d+$/);

    // Clicking Merge restores the single assistant block cleanly
    fireEvent.click(screen.getByRole('button', { name: /合并/ }));
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /合并/ })).toBeNull();
  });

  it('toggles share title visibility off/on when creating or updating, and omits heading in ShareViewer', async () => {
    const sid = 'sess-title-toggle-1';
    sessionStore.getState().ensureSession(sid);
    sessionStore.getState().addMessage(sid, {
      id: 'a1',
      role: 'agent',
      timestamp: 1000,
      parts: [{ type: 'content', content: [{ type: 'text', text: 'Standalone analysis report.' }] }],
    });

    const createMock = vi.fn(async (input) => ({
      shareId: 'NoTitleShare1234567890',
      sessionId: input.sessionId,
      title: input.title,
      ...(input.showTitle === false ? { showTitle: false } : {}),
      createdAt: '2026-12-29T08:00:00.000Z',
      messageCount: input.messages.length,
    }));
    const getMock = vi.fn(async () => ({
      version: 1 as const,
      shareId: 'NoTitleShare1234567890',
      sessionId: sid,
      title: 'Unrelated Session Topic',
      showTitle: false,
      createdAt: '2026-12-29T08:00:00.000Z',
      messageCount: 1,
      messages: [{ id: 'part:a1-0', role: 'assistant' as const, text: 'Standalone analysis report.' }],
      selectedBlockIds: ['part:a1-0'],
    }));
    const updateMock = vi.fn(async (_id, input) => ({
      shareId: 'NoTitleShare1234567890',
      sessionId: sid,
      title: input.title,
      ...(input.showTitle === false ? { showTitle: false } : {}),
      createdAt: '2026-12-29T08:00:00.000Z',
      updatedAt: '2026-12-29T08:05:00.000Z',
      messageCount: input.messages.length,
    }));

    const platform = makePlatform({
      shares: {
        create: createMock,
        get: getMock,
        update: updateMock,
        list: vi.fn(async () => []),
        remove: vi.fn(async () => true),
      },
    });

    const { unmount } = render(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView
              sessionId={sid}
              sessionTitleOverride="Unrelated Session Topic"
              showHeader={false}
              showRuntimeBars={false}
              shareMode={true}
            />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    const toggle = screen.getByRole('switch', { name: '显示标题' });
    const titleInput = screen.getByLabelText('分享标题') as HTMLInputElement;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(titleInput.disabled).toBe(false);
    expect(titleInput.value).toBe('Unrelated Session Topic');

    // Turn off title display
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(titleInput.disabled).toBe(true);
    expect(titleInput.value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /生成分享链接/ }));
    await waitFor(() => expect(createMock).toHaveBeenCalledTimes(1));
    expect(createMock.mock.calls[0][0].showTitle).toBe(false);
    expect(createMock.mock.calls[0][0].title).toBe('Unrelated Session Topic');

    // Existing shares popover indicates hidden title
    fireEvent.click(screen.getByRole('button', { name: /已分享 \(1\)/ }));
    expect(screen.getByText('无标题')).toBeTruthy();

    // Toggling back on after returning to selection preserves the original title input
    fireEvent.click(screen.getByRole('button', { name: '继续选择' }));
    fireEvent.click(screen.getByRole('switch', { name: '显示标题' }));
    expect((screen.getByLabelText('分享标题') as HTMLInputElement).value).toBe(
      'Unrelated Session Topic',
    );
    unmount();

    // Editing an existing share with showTitle: false restores toggle state as off, and toggling on updates it
    render(
      <PlatformContext.Provider value={platform}>
        <I18nProvider defaultLocale="zh-CN">
          <AcpContext.Provider value={makeAcpContext()}>
            <ChatView
              sessionId={sid}
              sessionTitleOverride="Unrelated Session Topic"
              showHeader={false}
              showRuntimeBars={false}
              shareMode={true}
              editingShareId="NoTitleShare1234567890"
            />
          </AcpContext.Provider>
        </I18nProvider>
      </PlatformContext.Provider>,
    );

    await waitFor(() => expect(getMock).toHaveBeenCalledWith('NoTitleShare1234567890'));
    const editToggle = screen.getByRole('switch', { name: '显示标题' });
    await waitFor(() => expect(editToggle.getAttribute('aria-checked')).toBe('false'));

    fireEvent.click(editToggle);
    expect(editToggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /更新分享/ }));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock.mock.calls[0][1].showTitle).toBe(true);
    cleanup();

    // ShareViewer omits <h1> and uses neutral document.title & download filename when showTitle === false
    const hiddenTitleSnapshot: HostSessionShareSnapshot = {
      version: 1,
      shareId: 'NoTitleShare1234567890',
      title: 'Unrelated Session Topic',
      showTitle: false,
      createdAt: '2026-12-29T08:00:00.000Z',
      messageCount: 1,
      messages: [{ id: 'part:a1-0', role: 'assistant', text: 'Standalone analysis report.' }],
    };

    render(
      <ShareViewer
        shareId={hiddenTitleSnapshot.shareId}
        initialSnapshot={hiddenTitleSnapshot}
      />,
    );

    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.queryByText('Unrelated Session Topic')).toBeNull();
    expect(screen.getByText('Standalone analysis report.')).toBeTruthy();
    expect(document.title).not.toBe('Unrelated Session Topic');

    const downloadLink = screen.getByRole('link', { name: /下载 Markdown|Download \.md/i });
    expect(downloadLink.getAttribute('download')).toBe('conversation.md');
  });
});
