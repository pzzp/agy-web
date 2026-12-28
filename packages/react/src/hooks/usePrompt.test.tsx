import React from 'react';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acpStore, sessionStore } from '@acp-components/core';
import type { AcpClient } from '@acp-components/core';
import { AcpContext } from '../context/AcpContext';
import { sessionPrefsStore } from './useSessionPrefs';
import { usePrompt } from './usePrompt';

function makeWrapper(getClient: (agentId: string) => AcpClient | null) {
  const ctxValue = {
    getClient,
    addAgent: vi.fn(),
    removeAgent: vi.fn(),
    reconnectAgent: vi.fn(),
  } as unknown as React.ContextType<typeof AcpContext>;
  return ({ children }: { children: React.ReactNode }) => (
    <AcpContext.Provider value={ctxValue}>{children}</AcpContext.Provider>
  );
}

describe('usePrompt disconnected failure propagation', () => {
  beforeEach(() => {
    sessionStore.setState({ sessions: new Map(), activeSessionId: null });
    sessionPrefsStore.setState({ pinned: [], recentOrder: [] });
    acpStore.setState({
      agents: new Map(),
      workspaces: new Map(),
      activeSessionId: null,
      pendingAuth: null,
    });
  });

  it('rejects send and steer when the owning ACP client is unavailable', async () => {
    const { result } = renderHook(() => usePrompt('sess-missing'), {
      wrapper: makeWrapper(() => null),
    });

    await expect(
      result.current.send([{ type: 'text', text: 'hello', _meta: null, annotations: null }]),
    ).rejects.toThrow(/not connected/i);

    await expect(
      result.current.steer([{ type: 'text', text: 'hello', _meta: null, annotations: null }]),
    ).rejects.toThrow(/not connected/i);
  });

  it('routes subagent prompts through agentIdOverride without promoting subagent IDs into sidebar prefs', async () => {
    const promptSpy = vi.fn(async () => ({ stopReason: 'end_turn' as const }));
    const mockClient = {
      protocolVersion: 1,
      prompt: promptSpy,
      cancel: vi.fn(async () => {}),
    } as unknown as AcpClient;
    const getClient = vi.fn((id: string) => (id === 'agy' ? mockClient : null));

    const { result } = renderHook(() => usePrompt('subagent-42', 'agy'), {
      wrapper: makeWrapper(getClient),
    });

    await result.current.send([{ type: 'text', text: 'follow up', _meta: null, annotations: null }]);

    expect(getClient).toHaveBeenCalledWith('agy');
    expect(promptSpy).toHaveBeenCalledWith('subagent-42', [
      { type: 'text', text: 'follow up', _meta: null, annotations: null },
    ]);
    expect(sessionPrefsStore.getState().recentOrder).not.toContain('subagent-42');
  });
});
