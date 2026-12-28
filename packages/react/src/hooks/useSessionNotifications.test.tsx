import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { acpStore, sessionStore } from '@acp-components/core';
import type { SessionMeta } from '@acp-components/core';
import { PlatformContext } from '../context/PlatformContext';
import type { Platform } from '../context/PlatformContext';
import { sessionActivityStore } from './useSessionActivity';
import { sessionUnreadStore } from './useSessionUnread';
import { workbenchUiStore } from './useWorkbenchUi';
import { useSessionNotifications } from './useSessionNotifications';

function seedWorkspace(ids: string[], activeSessionId: string | null) {
  const sessions = new Map<string, SessionMeta>();
  for (const id of ids) {
    sessions.set(id, { id, title: `Session ${id}`, cwd: '/ws', agentId: 'a', loaded: false });
  }
  acpStore.setState({
    workspaces: new Map([['/ws', { cwd: '/ws', sessions, sessionListCursors: new Map() }]]),
    activeSessionId,
    pendingAuth: null,
    agents: new Map(),
  });
}

describe('useSessionNotifications & sessionUnreadStore', () => {
  const notifySpy = vi.fn(async () => {});
  const platform: Platform = {
    platform: 'web',
    os: 'linux',
    storage: () => ({
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    }),
    dialogs: {
      openLink: vi.fn(),
      openFilePicker: vi.fn(async () => null),
      notify: notifySpy,
    },
  };

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(PlatformContext.Provider, { value: platform }, children);

  beforeEach(() => {
    notifySpy.mockClear();
    window.sessionStorage.removeItem('acp:unread-sessions');
    sessionStore.setState({ sessions: new Map() });
    sessionActivityStore.setState({ bySession: {}, epoch: 0, runtimeRevisions: {} });
    sessionUnreadStore.getState().clearAll();
    workbenchUiStore.setState({ activeWorkbenchView: 'sessions', desktopNotifications: true });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('marks unloaded background sessions unread when they finish and drop out of sessionActivityStore', () => {
    seedWorkspace(['s-active', 's-bg'], 's-active');
    const { unmount } = renderHook(() => useSessionNotifications(), { wrapper });

    // Background session s-bg is NOT loaded in sessionStore, only tracked in sessionActivityStore
    act(() => {
      sessionActivityStore.getState().replaceAll({
        's-bg': { runningTasks: 1, runningSubagents: 0, activePrompt: false },
      });
    });
    expect(sessionUnreadStore.getState().unreadIds.has('s-bg')).toBe(false);

    // Background task finishes and drops completely out of actState ({})
    act(() => {
      sessionActivityStore.getState().replaceAll({});
    });

    expect(sessionUnreadStore.getState().unreadIds.has('s-bg')).toBe(true);
    // Persisted in sessionStorage
    expect(JSON.parse(window.sessionStorage.getItem('acp:unread-sessions') || '[]')).toContain(
      's-bg',
    );
    unmount();
  });

  it('marks the active session unread when it finishes while the user is in Settings/Skills view, and clears on return', () => {
    seedWorkspace(['s1'], 's1');
    sessionStore.getState().ensureSession('s1');
    workbenchUiStore.setState({ activeWorkbenchView: 'settings' });

    const { unmount } = renderHook(() => useSessionNotifications(), { wrapper });

    act(() => {
      sessionStore.getState().setIsStreaming('s1', true);
    });
    act(() => {
      sessionStore.getState().setIsStreaming('s1', false);
    });

    expect(sessionUnreadStore.getState().unreadIds.has('s1')).toBe(true);

    // Returning to 'sessions' view marks active session read automatically
    act(() => {
      workbenchUiStore.getState().setActiveWorkbenchView('sessions');
    });
    expect(sessionUnreadStore.getState().unreadIds.has('s1')).toBe(false);
    unmount();
  });

  it('pruneUnknown removes deleted session ids from unreadIds and sessionStorage', () => {
    sessionUnreadStore.getState().markUnread('s1');
    sessionUnreadStore.getState().markUnread('s-deleted');
    sessionUnreadStore.getState().pruneUnknown(new Set(['s1']));

    expect(Array.from(sessionUnreadStore.getState().unreadIds)).toEqual(['s1']);
    expect(JSON.parse(window.sessionStorage.getItem('acp:unread-sessions') || '[]')).toEqual(['s1']);
  });

  it('marks unread and clears running badge when an already-streaming session at mount transitions straight to idle', () => {
    seedWorkspace(['s-active', 's-running'], 's-active');
    sessionStore.getState().ensureSession('s-running');
    sessionStore.getState().setIsStreaming('s-running', true);

    const { unmount } = renderHook(() => useSessionNotifications(), { wrapper });
    expect(document.title).toContain('Running');

    // Session finishes directly without intermediate chunks -> must not be short-circuited by empty seed sig
    act(() => {
      sessionStore.getState().setIsStreaming('s-running', false);
    });

    expect(sessionUnreadStore.getState().unreadIds.has('s-running')).toBe(true);
    expect(document.title).not.toContain('Running');
    unmount();
  });

  it('notifies on the first permission request for a newly ensured idle session', () => {
    seedWorkspace(['s-perm'], 's-perm');
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });

    const { unmount } = renderHook(() => useSessionNotifications(), { wrapper });

    act(() => {
      sessionStore.getState().ensureSession('s-perm');
      sessionStore.getState().addPermissionRequest('s-perm', {
        id: 'perm-1',
        sessionId: 's-perm',
        title: 'Run shell command',
        toolCall: { toolCallId: 'tc-perm-1' },
        options: [],
        resolve: () => {},
        reject: () => {},
      });
    });

    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith(expect.any(String), 'Run shell command');
    unmount();
  });
});
