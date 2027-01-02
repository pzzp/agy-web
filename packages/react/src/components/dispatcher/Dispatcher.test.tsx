import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acpStore, sessionStore } from '@acp-components/core';
import type { AcpClient, PlatformStorage } from '@acp-components/core';
import { AcpContext, type AcpContextValue } from '../../context/AcpContext';
import {
  PlatformContext,
  type HostDispatcherState,
  type HostManagedTask,
  type Platform,
  type PlatformDispatcher,
} from '../../context/PlatformContext';
import { dispatcherStore } from '../../hooks/useDispatcher';
import { ManagedTaskList } from './ManagedTaskList';
import { StagedTaskModal } from './StagedTaskModal';
import { ManagedTaskInfoStrip } from './ManagedTaskInfoStrip';

vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));

function makeTask(overrides: Partial<HostManagedTask> = {}): HostManagedTask {
  return {
    taskId: 'task-1',
    sessionId: null,
    status: 'staged',
    title: '重构登录鉴权流程',
    cwd: '/tmp/worktrees/agy-web/auth-refactor',
    projects: [
      {
        name: 'agy-web',
        rootPath: '/root/agy-web',
        branch: 'agy/auth-refactor',
        isWorktree: true,
        role: 'primary',
      },
      {
        name: 'shared-auth',
        rootPath: '/root/shared-auth',
        role: 'reference',
      },
    ],
    initialPrompt: '请重构登录鉴权流程，补充单元测试',
    workspaceContext: '工作目录：/tmp/worktrees/agy-web/auth-refactor\n分支：agy/auth-refactor',
    recommendedTier: 'balanced',
    worktree: {
      repoRoot: '/root/agy-web',
      path: '/tmp/worktrees/agy-web/auth-refactor',
      branch: 'agy/auth-refactor',
      baseBranch: 'main',
    },
    createdAt: '2027-01-02T10:00:00.000Z',
    updatedAt: '2027-01-02T10:00:00.000Z',
    ...overrides,
  };
}

function makePlatform(
  dispatcherOverrides: Partial<PlatformDispatcher> = {},
  writeText = vi.fn().mockResolvedValue(undefined),
): Platform {
  const dispatcher: PlatformDispatcher = {
    load: vi.fn().mockResolvedValue({
      version: 1,
      cwd: '/tmp/dispatcher',
      revision: 1,
      segments: [],
      projects: [],
      tasks: [],
    }),
    appendSegment: vi.fn(),
    clear: vi.fn(),
    updateTask: vi.fn().mockImplementation(async (taskId, patch) => {
      const existing = dispatcherStore.getState().tasks.find((t) => t.taskId === taskId) ?? makeTask({ taskId });
      return {
        task: { ...existing, ...patch, updatedAt: '2027-01-02T10:05:00.000Z' },
        revision: 2,
      };
    }),
    deleteTask: vi.fn().mockResolvedValue({ ok: true, worktreeRemoved: false, revision: 3 }),
    ...dispatcherOverrides,
  };
  const memoryStorage = new Map<string, string>();
  const storageAdapter: PlatformStorage = {
    getItem: async (key) => memoryStorage.get(key) ?? null,
    setItem: async (key, value) => {
      memoryStorage.set(key, value);
    },
    removeItem: async (key) => {
      memoryStorage.delete(key);
    },
  };
  return {
    platform: 'web',
    os: 'linux',
    storage: () => storageAdapter,
    clipboard: { writeText },
    dispatcher,
  };
}

const baseAcpContext: AcpContextValue = {
  getClient: () => null,
  agents: [],
  addAgent: async () => {},
  removeAgent: async () => {},
  builtinAgentIds: new Set(),
  isReady: true,
};

beforeEach(() => {
  dispatcherStore.getState().__resetForTests();
  acpStore.setState({
    agents: new Map(),
    workspaces: new Map(),
    activeSessionId: null,
    pendingAuth: null,
  });
  sessionStore.setState({ sessions: new Map() });
});

describe('ManagedTaskList', () => {
  it('renders task metadata (title, cwd, project, branch), copies cwd, and filters by status/query', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const platform = makePlatform({}, writeText);
    const stagedTask = makeTask({ taskId: 'task-staged', status: 'staged', title: '待确认登录任务' });
    const archivedTask = makeTask({
      taskId: 'task-archived',
      status: 'archived',
      sessionId: 'sess-old',
      title: '已归档历史任务',
      cwd: '/root/legacy-repo',
    });

    dispatcherStore.getState().applyHostState({
      version: 1,
      cwd: '/tmp/dispatcher',
      revision: 1,
      segments: [],
      projects: [],
      tasks: [stagedTask, archivedTask],
    });

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={baseAcpContext}>
          <ManagedTaskList />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    // Default "活跃" filter shows non-archived task with title, project, branch, and cwd
    expect(screen.getByText('待确认登录任务')).not.toBeNull();
    expect(screen.getByText('/tmp/worktrees/agy-web/auth-refactor')).not.toBeNull();
    expect(screen.getByText('agy-web')).not.toBeNull();
    expect(screen.getByText('agy/auth-refactor')).not.toBeNull();
    expect(screen.queryByText('已归档历史任务')).toBeNull();

    // Copy cwd button copies exact task.cwd
    fireEvent.click(screen.getByRole('button', { name: '复制目录路径' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('/tmp/worktrees/agy-web/auth-refactor');
    });

    // Clicking staged card opens Pre-flight modal state
    fireEvent.click(screen.getByText('待确认登录任务'));
    expect(dispatcherStore.getState().activeStagedTaskId).toBe('task-staged');

    // Switching to 已归档 reveals archived task
    fireEvent.click(screen.getByRole('button', { name: '已归档' }));
    expect(screen.getByText('已归档历史任务')).not.toBeNull();
    expect(screen.queryByText('待确认登录任务')).toBeNull();
  });
});

describe('StagedTaskModal', () => {
  it('auto-pops on task_staged event, preserves verbatim prompt, applies model/thought_level, and launches session', async () => {
    const task = makeTask({ taskId: 'task-pop' });
    const hostState: HostDispatcherState = {
      version: 1,
      cwd: '/tmp/dispatcher',
      revision: 2,
      segments: [],
      projects: [],
      tasks: [task],
    };
    const updateTask = vi.fn().mockImplementation(async (_id, patch) => ({
      task: { ...task, ...patch },
      revision: 3,
    }));
    const platform = makePlatform({
      load: vi.fn().mockResolvedValue(hostState),
      updateTask,
    });

    acpStore.getState().addAgent({
      id: 'agy',
      name: 'Antigravity',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-flash',
          options: [
            { value: 'gemini-flash', name: 'Gemini Flash' },
            { value: 'gemini-pro', name: 'Gemini Pro' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });

    const newSession = vi.fn().mockResolvedValue({ sessionId: 'sess-launched-1' });
    const setSessionConfigOption = vi.fn().mockResolvedValue({});
    const prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    const client = {
      capabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
      newSession,
      setSessionConfigOption,
      prompt,
    } as unknown as AcpClient;
    const onStarted = vi.fn();

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={{ ...baseAcpContext, getClient: () => client }}>
          <StagedTaskModal onStarted={onStarted} />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    // Simulate SSE task_staged notification
    dispatcherStore
      .getState()
      .handleHostEvent({ type: 'task_staged', revision: 2, taskId: 'task-pop' }, platform.dispatcher);

    const dialog = await screen.findByRole('dialog', { name: '确认启动托管任务' });
    expect(dialog).not.toBeNull();
    expect(dispatcherStore.getState().sidebarTab).toBe('tasks');

    // Verbatim prompt is pre-filled and editable
    const promptBox = screen.getByDisplayValue('请重构登录鉴权流程，补充单元测试');
    fireEvent.change(promptBox, { target: { value: '请重构登录鉴权流程，并加上边界测试' } });

    // Confirm and start
    fireEvent.click(screen.getByRole('button', { name: /确认并开始任务/ }));

    await waitFor(() => {
      expect(newSession).toHaveBeenCalledWith(
        '/tmp/worktrees/agy-web/auth-refactor',
        [],
        expect.objectContaining({
          antigravity: expect.objectContaining({
            systemPrompt: expect.objectContaining({
              append: expect.stringContaining('分支：agy/auth-refactor'),
            }),
          }),
        }),
      );
      expect(setSessionConfigOption).toHaveBeenCalledWith('sess-launched-1', 'model', 'gemini-flash');
      expect(setSessionConfigOption).toHaveBeenCalledWith('sess-launched-1', 'thought_level', 'medium');
      expect(updateTask).toHaveBeenCalledWith(
        'task-pop',
        expect.objectContaining({
          status: 'active',
          sessionId: 'sess-launched-1',
          initialPrompt: '请重构登录鉴权流程，并加上边界测试',
        }),
      );
      expect(prompt).toHaveBeenCalledWith('sess-launched-1', [
        { type: 'text', text: '请重构登录鉴权流程，并加上边界测试' },
      ]);
      expect(onStarted).toHaveBeenCalledWith('sess-launched-1');
    });

    // Modal closes after launch and managed worktree workspace stays internal (does not pollute manual workspaces)
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(acpStore.getState().workspaces.get('/tmp/worktrees/agy-web/auth-refactor')?.internal).toBe(true);
  });

  it('preserves in-progress user edits across background SSE state refreshes', async () => {
    const task = makeTask({ taskId: 'task-edit-keep' });
    const platform = makePlatform();
    acpStore.getState().addAgent({
      id: 'agy',
      name: 'Antigravity',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
    dispatcherStore.getState().applyHostState({
      version: 1,
      cwd: '/tmp/dispatcher',
      revision: 1,
      segments: [],
      projects: [],
      tasks: [task],
    });
    dispatcherStore.getState().openStagedTask('task-edit-keep');

    render(
      <PlatformContext.Provider value={platform}>
        <AcpContext.Provider value={baseAcpContext}>
          <StagedTaskModal />
        </AcpContext.Provider>
      </PlatformContext.Provider>,
    );

    const promptBox = screen.getByDisplayValue('请重构登录鉴权流程，补充单元测试') as HTMLTextAreaElement;
    fireEvent.change(promptBox, { target: { value: '用户正在编辑的新提示词' } });

    // Simulate background SSE state refresh delivering a new task object reference
    dispatcherStore.getState().applyHostState({
      version: 1,
      cwd: '/tmp/dispatcher',
      revision: 2,
      segments: [],
      projects: [],
      tasks: [{ ...task, updatedAt: '2027-01-02T10:02:00.000Z' }],
    });

    expect(promptBox.value).toBe('用户正在编辑的新提示词');
  });

  it('handles in-flight hydrateFromServer racing an SSE task_staged event via trailing fetch', async () => {
    const stagedTask = makeTask({ taskId: 'task-raced' });
    let resolveFirst!: (val: HostDispatcherState) => void;
    const firstPromise = new Promise<HostDispatcherState>((resolve) => {
      resolveFirst = resolve;
    });
    const load = vi
      .fn()
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({
        version: 1,
        cwd: '/tmp/dispatcher',
        revision: 2,
        segments: [],
        projects: [],
        tasks: [stagedTask],
      });
    const platform = makePlatform({ load });

    // Start initial hydrate (revision 1)
    const p1 = dispatcherStore.getState().hydrateFromServer(platform.dispatcher);
    // SSE task_staged (revision 2) arrives while initial load is still in flight
    dispatcherStore
      .getState()
      .handleHostEvent({ type: 'task_staged', revision: 2, taskId: 'task-raced' }, platform.dispatcher);

    // Resolve the first stale request (revision 1)
    resolveFirst({
      version: 1,
      cwd: '/tmp/dispatcher',
      revision: 1,
      segments: [],
      projects: [],
      tasks: [],
    });
    await p1;

    await waitFor(() => {
      expect(load).toHaveBeenCalledTimes(2);
      expect(dispatcherStore.getState().activeStagedTaskId).toBe('task-raced');
      expect(dispatcherStore.getState().sidebarTab).toBe('tasks');
    });
  });

  it('allows explicit user addWorkspace(cwd) to promote a direct-mode managed task workspace without deleting it', () => {
    const directTask = makeTask({
      taskId: 'task-direct',
      status: 'active',
      sessionId: 'sess-direct-1',
      cwd: '/root/agy-web',
      worktree: undefined,
    });
    acpStore.getState().addAgent({
      id: 'agy',
      name: 'Antigravity',
      status: 'connected',
      agentInfo: null,
      capabilities: null,
      authMethods: [],
    });
    // Dispatcher hydrates BEFORE PlatformWorkspacesAuto
    dispatcherStore.getState().applyHostState({
      version: 1,
      cwd: '/tmp/dispatcher',
      revision: 1,
      segments: [],
      projects: [],
      tasks: [directTask],
    });
    expect(acpStore.getState().workspaces.get('/root/agy-web')?.internal).toBe(true);

    // PlatformWorkspacesAuto (or user "+ Add Workspace") adds /root/agy-web
    acpStore.getState().addWorkspace('/root/agy-web');
    expect(acpStore.getState().workspaces.get('/root/agy-web')?.internal).toBe(false);
    expect(acpStore.getState().workspaces.get('/root/agy-web')?.sessions.has('sess-direct-1')).toBe(true);
  });
});

describe('ManagedTaskInfoStrip', () => {
  it('surfaces title, related projects, branch, and 1-click copyable cwd inside active task sessions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const platform = makePlatform({}, writeText);
    const task = makeTask({ status: 'active', sessionId: 'sess-active-1' });

    render(
      <PlatformContext.Provider value={platform}>
        <ManagedTaskInfoStrip task={task} />
      </PlatformContext.Provider>,
    );

    expect(screen.getByText('重构登录鉴权流程')).not.toBeNull();
    expect(screen.getByText('agy-web')).not.toBeNull();
    expect(screen.getByText('shared-auth (参考)')).not.toBeNull();
    expect(screen.getByText('agy/auth-refactor')).not.toBeNull();
    expect(screen.getByText('/tmp/worktrees/agy-web/auth-refactor')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /复制路径/ }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('/tmp/worktrees/agy-web/auth-refactor');
    });
  });
});
